package city.reclaimchennai.cam;

import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Address;
import android.location.Geocoder;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.database.Cursor;
import android.content.SharedPreferences;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.util.Base64;

import androidx.core.content.FileProvider;

import android.Manifest;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.getcapacitor.annotation.ActivityCallback;
import androidx.activity.result.ActivityResult;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.ByteArrayOutputStream;
import com.getcapacitor.JSArray;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/**
 * Native services the WebView cannot provide:
 *  - reverseGeocode: android.location.Geocoder in the locale the caller
 *    asks for ("lang": en/ta/hi), defaulting to English rather than the
 *    device language — the watermark's language is a per-card setting, not
 *    whatever the phone happens to be set to. Runs off the bridge thread
 *    (the sync Geocoder call can block on a network round-trip).
 *  - saveToGallery (begin/chunk/end): streamed MediaStore insert into
 *    DCIM/GPS Camera. Streaming matters: a single-message base64 of a
 *    full-sensor photo took seconds to cross the JS bridge, and a long
 *    video could OOM it. Chunks bound both memory and latency.
 */
@CapacitorPlugin(
    name = "NativeBridge",
    permissions = {
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA }),
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }),
        @Permission(alias = "location", strings = {
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION
        }),
        @Permission(alias = "storage", strings = {
            Manifest.permission.WRITE_EXTERNAL_STORAGE
        })
    }
)
public class NativeBridgePlugin extends Plugin {

    /** Permission states only — never prompts. The web layer uses this to
     *  decide whether to show the first-run "Enable camera" gate. */
    @PluginMethod
    public void checkMediaPermissions(PluginCall call) {
        resolvePermissionStates(call);
    }

    /**
     * Route the volume rocker to the shutter, or leave it to the system.
     *
     * Only the live viewfinder asks for it. Everywhere else — the gallery
     * above all, where the rocker has to set playback volume for a recorded
     * video — the keys must behave normally.
     */
    /** Back pressed at the camera root: hand the screen back to Android. */
    @PluginMethod
    public void minimizeApp(PluginCall call) {
        try {
            getActivity().moveTaskToBack(true);
        } catch (Exception ignored) {
            // worst case the app stays up — never crash on a back press
        }
        call.resolve();
    }

    /**
     * Shutter feedback, straight to the phone's vibrator.
     *
     * navigator.vibrate() exists in the WebView but does not reliably fire
     * there — the owner reported no feedback at all with the web API and
     * the VIBRATE permission in place. Going through the system service
     * removes the doubt. `pattern` is the same shape the web API takes:
     * alternating wait/vibrate milliseconds.
     */

    /** Held focus, so it can be handed back on the way out. */
    private AudioFocusRequest audioFocusRequest = null;
    private boolean holdingAudioFocus = false;

    /**
     * Take or hand back Android audio focus around microphone use.
     *
     * Opening a mic pauses whatever the user was listening to, but
     * RELEASING the mic does not resume it — a media app only resumes when
     * the focus holder abandons focus and it receives AUDIOFOCUS_GAIN. We
     * never requested focus, so we never abandoned it, and music stayed
     * dead after leaving the app.
     *
     * TRANSIENT is deliberate: it tells the other app this is a short
     * interruption to come back from, which is exactly what metering the
     * noise level or recording a clip is.
     */
    @PluginMethod
    public void audioFocus(PluginCall call) {
        final boolean hold = Boolean.TRUE.equals(call.getBoolean("hold", false));
        JSObject out = new JSObject();
        try {
            AudioManager am =
                (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
            if (am == null) {
                out.put("ok", false);
                call.resolve(out);
                return;
            }
            if (hold) {
                if (!holdingAudioFocus) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        AudioAttributes attrs = new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build();
                        audioFocusRequest = new AudioFocusRequest.Builder(
                                AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                            .setAudioAttributes(attrs)
                            .setWillPauseWhenDucked(true)
                            .build();
                        am.requestAudioFocus(audioFocusRequest);
                    } else {
                        am.requestAudioFocus(null,
                            AudioManager.STREAM_MUSIC,
                            AudioManager.AUDIOFOCUS_GAIN_TRANSIENT);
                    }
                    holdingAudioFocus = true;
                }
            } else if (holdingAudioFocus) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                        && audioFocusRequest != null) {
                    am.abandonAudioFocusRequest(audioFocusRequest);
                    audioFocusRequest = null;
                } else {
                    am.abandonAudioFocus(null);
                }
                holdingAudioFocus = false;
            }
            out.put("ok", true);
            out.put("holding", holdingAudioFocus);
            call.resolve(out);
        } catch (Exception e) {
            out.put("ok", false);
            call.resolve(out);
        }
    }

    @Override
    protected void handleOnPause() {
        // leaving the app must hand the music back even if the web layer
        // never got its visibilitychange in
        try {
            if (holdingAudioFocus) {
                AudioManager am = (AudioManager)
                    getContext().getSystemService(Context.AUDIO_SERVICE);
                if (am != null) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                            && audioFocusRequest != null) {
                        am.abandonAudioFocusRequest(audioFocusRequest);
                        audioFocusRequest = null;
                    } else {
                        am.abandonAudioFocus(null);
                    }
                }
                holdingAudioFocus = false;
            }
        } catch (Exception ignored) {
            // never let this stop the activity pausing
        }
        super.handleOnPause();
    }

    @PluginMethod
    public void vibrate(PluginCall call) {
        try {
            com.getcapacitor.JSArray arr = call.getArray("pattern");
            long[] pattern;
            if (arr != null && arr.length() > 0) {
                pattern = new long[arr.length()];
                for (int i = 0; i < arr.length(); i++) {
                    pattern[i] = ((Number) arr.get(i)).longValue();
                }
            } else {
                pattern = new long[] { 0, 35 };
            }
            android.os.Vibrator v;
            if (Build.VERSION.SDK_INT >= 31) {
                android.os.VibratorManager vm = (android.os.VibratorManager)
                    getContext().getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                v = vm != null ? vm.getDefaultVibrator() : null;
            } else {
                v = (android.os.Vibrator)
                    getContext().getSystemService(Context.VIBRATOR_SERVICE);
            }
            if (v != null && v.hasVibrator()) {
                // -1: play the pattern once, never repeat
                v.vibrate(android.os.VibrationEffect.createWaveform(pattern, -1));
            }
        } catch (Exception ignored) {
            // no vibrator, or the user has haptics off — never fail a capture
        }
        call.resolve();
    }

    @PluginMethod
    public void setShutterKeys(PluginCall call) {
        MainActivity.setShutterKeys(call.getBoolean("enabled", false));
        call.resolve();
    }

    /**
     * Keep the screen on while a video records (web: lib/keepAwake.ts).
     * Without it the phone's screen timeout — 15 s on many phones — turned
     * the screen off mid-recording, the page went hidden, and the camera
     * screen stopped the clip. FLAG_KEEP_SCREEN_ON needs no permission and
     * only holds while this window is showing, so it cannot leak past the
     * app; it is still cleared the moment the recording ends.
     */
    @PluginMethod
    public void keepScreenOn(PluginCall call) {
        final boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        final android.app.Activity activity = getActivity();
        if (activity == null) {
            call.resolve();
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                android.view.Window w = activity.getWindow();
                if (on) {
                    w.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                } else {
                    w.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            } catch (Exception ignored) {
                // never let this break a recording
            }
        });
        call.resolve();
    }

    /**
     * Mock-location disclosure (NOT a restriction — spoofing stays
     * allowed, it just gets labelled). Reads the last known fix from both
     * providers and reports Android's own isMock()/isFromMockProvider()
     * flag, so a photo taken while a fake-GPS app is feeding the system
     * can be stamped honestly instead of silently passing as genuine.
     */
    @PluginMethod
    public void checkMockLocation(PluginCall call) {
        JSObject out = new JSObject();
        boolean mock = false;
        try {
            if (androidx.core.content.ContextCompat.checkSelfPermission(
                    getContext(), Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED) {
                android.location.LocationManager lm =
                    (android.location.LocationManager)
                        getContext().getSystemService(Context.LOCATION_SERVICE);
                if (lm != null) {
                    String[] providers = {
                        android.location.LocationManager.GPS_PROVIDER,
                        android.location.LocationManager.NETWORK_PROVIDER,
                        android.location.LocationManager.FUSED_PROVIDER
                    };
                    for (String p : providers) {
                        try {
                            android.location.Location loc = lm.getLastKnownLocation(p);
                            if (loc == null) continue;
                            boolean isMock = Build.VERSION.SDK_INT >= 31
                                ? loc.isMock()
                                : loc.isFromMockProvider();
                            if (isMock) {
                                mock = true;
                                break;
                            }
                        } catch (SecurityException | IllegalArgumentException ignored) {
                            // provider unavailable on this device
                        }
                    }
                }
            }
        } catch (Exception ignored) {
            // treat failures as "unknown" (not mock) — never block a capture
        }
        out.put("mock", mock);
        call.resolve(out);
    }

    /**
     * First-run fix: request the Android runtime permissions NATIVELY,
     * before the WebView ever calls getUserMedia. When getUserMedia fires
     * while the OS permission dialog is still pending, the WebView caches
     * a denial for the page's lifetime — the camera then stays black until
     * the app restarts, no matter how often JS retries. Granting first
     * makes the WebView's own permission check pass immediately.
     */
    @PluginMethod
    public void ensureMediaPermissions(PluginCall call) {
        if (getPermissionState("camera") == PermissionState.GRANTED
                && getPermissionState("microphone") == PermissionState.GRANTED
                && getPermissionState("location") == PermissionState.GRANTED) {
            resolvePermissionStates(call);
            return;
        }
        String[] aliases = Build.VERSION.SDK_INT < 29
            ? new String[] { "camera", "microphone", "location", "storage" }
            : new String[] { "camera", "microphone", "location" };
        requestPermissionForAliases(aliases, call, "mediaPermsCallback");
    }

    /**
     * Step 1 of the split first-run flow: camera + microphone ONLY. The
     * combined 3-permission request crashed some devices at its tail end
     * — smaller atomic steps survive: even if the app dies between steps,
     * the next launch's state check resumes exactly where it left off.
     */
    @PluginMethod
    public void requestCameraPermissions(PluginCall call) {
        if (getPermissionState("camera") == PermissionState.GRANTED
                && getPermissionState("microphone") == PermissionState.GRANTED) {
            resolvePermissionStates(call);
            return;
        }
        String[] aliases = Build.VERSION.SDK_INT < 29
            ? new String[] { "camera", "microphone", "storage" }
            : new String[] { "camera", "microphone" };
        requestPermissionForAliases(aliases, call, "mediaPermsCallback");
    }

    /** Step 2, requested solo once the camera is already up and stable. */
    @PluginMethod
    public void requestLocationPermission(PluginCall call) {
        if (getPermissionState("location") == PermissionState.GRANTED) {
            resolvePermissionStates(call);
            return;
        }
        requestPermissionForAliases(
            new String[] { "location" }, call, "mediaPermsCallback");
    }

    /**
     * Location via CLASSIC ActivityCompat — no Capacitor launcher, no
     * PluginCall held across the dialog, no WebView geolocation callback.
     * Resolves immediately; the grant lands as a "gpscamLocationGranted"
     * window event from MainActivity.onRequestPermissionsResult. This
     * replaced the launcher-based path after field crashes the moment
     * location was granted.
     */
    @PluginMethod
    public void requestLocationNative(PluginCall call) {
        try {
            androidx.core.app.ActivityCompat.requestPermissions(
                getActivity(),
                new String[] {
                    Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION
                },
                MainActivity.REQ_LOCATION
            );
        } catch (Exception ignored) {
            // state re-checked on next boot regardless
        }
        JSObject out = new JSObject();
        out.put("requested", true);
        call.resolve(out);
    }

    @PermissionCallback
    private void mediaPermsCallback(PluginCall call) {
        try {
            resolvePermissionStates(call);
        } catch (Exception e) {
            // never let a result-handling surprise take the process down
            call.resolve(new JSObject());
        }
    }

    private void resolvePermissionStates(PluginCall call) {
        JSObject out = new JSObject();
        out.put("camera", getPermissionState("camera") == PermissionState.GRANTED);
        out.put("microphone", getPermissionState("microphone") == PermissionState.GRANTED);
        out.put("location", getPermissionState("location") == PermissionState.GRANTED);
        call.resolve(out);
    }

    @PluginMethod
    public void reverseGeocode(PluginCall call) {
        final double lat = call.getDouble("lat", 0.0);
        final double lng = call.getDouble("lng", 0.0);
        final String lang = call.getString("lang", "en");
        final Context ctx = getContext();
        new Thread(() -> {
            JSObject out = new JSObject();
            try {
                if (!Geocoder.isPresent()) {
                    out.put("ok", false);
                    call.resolve(out);
                    return;
                }
                // Every card language, not just Tamil and Hindi: a Kannada or
                // Telugu card asked in English and then fell through to a
                // web provider to get its own script.
                Locale locale = "en".equals(lang) || lang == null || lang.isEmpty()
                    ? Locale.ENGLISH
                    : new Locale(lang, "IN");
                Geocoder geocoder = new Geocoder(ctx, locale);
                // Several results, not one. Android returns the same point at
                // several granularities — street, area, locality — and the
                // area a person would name is often only in the second or
                // third: the first can climb straight from the road to the
                // municipal zone ("…Salai, Perungudi, Chennai") without ever
                // naming the neighbourhood. The JS side judges every name
                // against our own boundary and place data (lib/geo/refine.ts).
                @SuppressWarnings("deprecation")
                List<Address> results = geocoder.getFromLocation(lat, lng, 5);
                if (results == null || results.isEmpty()) {
                    out.put("ok", false);
                    call.resolve(out);
                    return;
                }
                // The nearest result. When Google has only a Plus Code for
                // the exact spot ("26RM+6F4, Nungambakkam…") a later result
                // may name the street — but only one that is actually
                // here: taking the next result regardless put a building
                // on a different street on the card (v1.47). Otherwise the
                // first answer stands, and JS drops the grid code from it.
                Address a = results.get(0);
                String first0 = a.getMaxAddressLineIndex() >= 0 ? a.getAddressLine(0) : null;
                if (first0 != null && PLUS_CODE.matcher(first0).find()) {
                    for (Address r : results) {
                        String line0 = r.getMaxAddressLineIndex() >= 0 ? r.getAddressLine(0) : null;
                        if (line0 == null || PLUS_CODE.matcher(line0).find()) continue;
                        if (!r.hasLatitude() || !r.hasLongitude()) continue;
                        float[] d = new float[1];
                        android.location.Location.distanceBetween(lat, lng, r.getLatitude(), r.getLongitude(), d);
                        if (d[0] <= 30f) {
                            a = r;
                            break;
                        }
                    }
                }
                StringBuilder line = new StringBuilder();
                for (int i = 0; i <= a.getMaxAddressLineIndex(); i++) {
                    if (line.length() > 0) line.append(", ");
                    line.append(a.getAddressLine(i));
                }
                out.put("ok", line.length() > 0);
                out.put("addressLine", line.toString());
                if (a.getSubLocality() != null) out.put("subLocality", a.getSubLocality());
                if (a.getLocality() != null) out.put("locality", a.getLocality());
                if (a.getAdminArea() != null) out.put("adminArea", a.getAdminArea());
                if (a.getSubAdminArea() != null) out.put("subAdminArea", a.getSubAdminArea());
                com.getcapacitor.JSArray alts = new com.getcapacitor.JSArray();
                java.util.LinkedHashSet<String> seen = new java.util.LinkedHashSet<>();
                if (a.getSubLocality() != null) seen.add(a.getSubLocality());
                for (Address r : results) {
                    if (r == a) continue;
                    String sl = r.getSubLocality();
                    if (sl != null && seen.add(sl)) alts.put(sl);
                }
                if (alts.length() > 0) out.put("altSubLocalities", alts);
                // Every answer, with where each one is. The first is the
                // nearest BUILDING Google knows, and a corner plot faces the
                // side street: standing on a main road a few metres from a
                // junction printed the side street's address. The JS side
                // chooses the street from all of them (lib/geo/pickAddress.ts).
                com.getcapacitor.JSArray all = new com.getcapacitor.JSArray();
                for (Address r : results) {
                    JSObject c = describeAddress(r);
                    if (r.getAdminArea() != null) c.put("adminArea", r.getAdminArea());
                    if (r.getSubAdminArea() != null) c.put("subAdminArea", r.getSubAdminArea());
                    all.put(c);
                }
                out.put("results", all);
                call.resolve(out);
            } catch (Exception e) {
                out.put("ok", false);
                call.resolve(out);
            }
        }).start();
    }

    /**
     * Every distinct address the phone's geocoder knows within about
     * {@code radius} metres — for the address chooser, where the person
     * picks the building or tenant they are actually at.
     *
     * One lookup answers for one point, and the geocoder snaps a point to
     * the nearest thing it knows, so the centre alone tends to return the
     * same building at five granularities. Probing four points around it
     * as well finds the neighbours: the building across a lane, the other
     * frontage of a corner plot, the next tenant in a complex.
     */
    @PluginMethod
    public void nearbyAddresses(PluginCall call) {
        final double lat = call.getDouble("lat", 0.0);
        final double lng = call.getDouble("lng", 0.0);
        final double radius = call.getDouble("radius", 50.0);
        final String lang = call.getString("lang", "en");
        final Context ctx = getContext();
        new Thread(() -> {
            JSObject out = new JSObject();
            com.getcapacitor.JSArray list = new com.getcapacitor.JSArray();
            try {
                if (!Geocoder.isPresent()) {
                    out.put("ok", false);
                    call.resolve(out);
                    return;
                }
                Geocoder geocoder = new Geocoder(ctx, localeFor(lang));
                double dLat = radius * 0.7 / 111_320.0;
                double dLng = dLat / Math.max(0.2, Math.cos(Math.toRadians(lat)));
                double[][] probes = {
                    {lat, lng}, {lat + dLat, lng}, {lat - dLat, lng},
                    {lat, lng + dLng}, {lat, lng - dLng},
                };
                java.util.LinkedHashSet<String> seen = new java.util.LinkedHashSet<>();
                for (double[] p : probes) {
                    @SuppressWarnings("deprecation")
                    List<Address> results = geocoder.getFromLocation(p[0], p[1], 5);
                    if (results == null) continue;
                    for (Address a : results) {
                        JSObject c = describeAddress(a);
                        String key = c.optString("line", "");
                        if (key.isEmpty() || !seen.add(key)) continue;
                        list.put(c);
                    }
                }
                out.put("ok", true);
                out.put("results", list);
            } catch (Exception e) {
                out.put("ok", list.length() > 0);
                out.put("results", list);
            }
            call.resolve(out);
        }).start();
    }

    /**
     * Places matching a name, within about {@code km} of a point — the
     * chooser's search, for a building the probes did not find.
     */
    @PluginMethod
    public void searchAddresses(PluginCall call) {
        final String query = call.getString("query", "");
        final double lat = call.getDouble("lat", 0.0);
        final double lng = call.getDouble("lng", 0.0);
        final double km = call.getDouble("km", 1.0);
        final String lang = call.getString("lang", "en");
        final Context ctx = getContext();
        new Thread(() -> {
            JSObject out = new JSObject();
            com.getcapacitor.JSArray list = new com.getcapacitor.JSArray();
            try {
                if (!Geocoder.isPresent() || query.trim().isEmpty()) {
                    out.put("ok", false);
                    call.resolve(out);
                    return;
                }
                Geocoder geocoder = new Geocoder(ctx, localeFor(lang));
                double dLat = km * 1000 / 111_320.0;
                double dLng = dLat / Math.max(0.2, Math.cos(Math.toRadians(lat)));
                @SuppressWarnings("deprecation")
                List<Address> results = geocoder.getFromLocationName(
                    query, 8, lat - dLat, lng - dLng, lat + dLat, lng + dLng);
                if (results != null) {
                    for (Address a : results) list.put(describeAddress(a));
                }
                out.put("ok", true);
                out.put("results", list);
            } catch (Exception e) {
                out.put("ok", false);
                out.put("results", list);
            }
            call.resolve(out);
        }).start();
    }

    private static Locale localeFor(String lang) {
        return "en".equals(lang) || lang == null || lang.isEmpty()
            ? Locale.ENGLISH
            : new Locale(lang, "IN");
    }

    /** One geocoder result as the chooser shows it. */
    private static JSObject describeAddress(Address a) {
        JSObject c = new JSObject();
        StringBuilder line = new StringBuilder();
        for (int i = 0; i <= a.getMaxAddressLineIndex(); i++) {
            if (line.length() > 0) line.append(", ");
            line.append(a.getAddressLine(i));
        }
        c.put("line", line.toString());
        // the feature name is the building, premises or POI when there is
        // one — and just the house number or road when there is not
        if (a.getFeatureName() != null) c.put("feature", a.getFeatureName());
        if (a.getPremises() != null) c.put("premises", a.getPremises());
        if (a.getThoroughfare() != null) c.put("thoroughfare", a.getThoroughfare());
        if (a.getSubThoroughfare() != null) c.put("subThoroughfare", a.getSubThoroughfare());
        if (a.getSubLocality() != null) c.put("subLocality", a.getSubLocality());
        if (a.getLocality() != null) c.put("locality", a.getLocality());
        if (a.hasLatitude() && a.hasLongitude()) {
            c.put("lat", a.getLatitude());
            c.put("lng", a.getLongitude());
        }
        return c;
    }

    private static final java.util.regex.Pattern PLUS_CODE =
        java.util.regex.Pattern.compile("^[23456789CFGHJMPQRVWX]{2,8}\\+[23456789CFGHJMPQRVWX]{0,3}\\b",
            java.util.regex.Pattern.CASE_INSENSITIVE);

    /** Installed APK version — shown in About so update state is
     *  verifiable at a glance. */
    @PluginMethod
    public void getAppInfo(PluginCall call) {
        JSObject out = new JSObject();
        try {
            android.content.pm.PackageInfo pi = getContext()
                .getPackageManager()
                .getPackageInfo(getContext().getPackageName(), 0);
            out.put("ok", true);
            out.put("versionName", pi.versionName);
            out.put("versionCode",
                Build.VERSION.SDK_INT >= 28
                    ? pi.getLongVersionCode()
                    : pi.versionCode);
            // who installed it: "com.android.vending" is Google Play, and
            // an update has to come from there; anything else (a browser,
            // Obtainium, a file manager) takes the APK from the website
            String installer = null;
            try {
                android.content.pm.PackageManager pm = getContext().getPackageManager();
                installer = Build.VERSION.SDK_INT >= 30
                    ? pm.getInstallSourceInfo(getContext().getPackageName()).getInstallingPackageName()
                    : pm.getInstallerPackageName(getContext().getPackageName());
            } catch (Exception ignored) {
                // unknown: treated as not from Play
            }
            out.put("installer", installer);
        } catch (Exception e) {
            out.put("ok", false);
        }
        call.resolve(out);
    }

    /**
     * Open a link outside the app: the Play Store's page for an update,
     * or the website's APK in the browser, which downloads it and hands it
     * to Android's installer. The app never installs anything itself.
     */
    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !(url.startsWith("https://") || url.startsWith("market://"))) {
            call.reject("unsupported url");
            return;
        }
        try {
            android.content.Intent i = new android.content.Intent(
                android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url));
            i.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
            if (url.startsWith("market://")) i.setPackage("com.android.vending");
            getContext().startActivity(i);
            JSObject out = new JSObject();
            out.put("ok", true);
            call.resolve(out);
        } catch (Exception e) {
            if (url.startsWith("market://")) {
                // no Play Store app: its web page
                try {
                    android.content.Intent w = new android.content.Intent(
                        android.content.Intent.ACTION_VIEW,
                        android.net.Uri.parse("https://play.google.com/store/apps/details?id=" + getContext().getPackageName()));
                    w.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(w);
                    JSObject out = new JSObject();
                    out.put("ok", true);
                    call.resolve(out);
                    return;
                } catch (Exception ignored) {
                    // fall through
                }
            }
            call.reject("no app to open it");
        }
    }

    // ---- Play in-app updates ---------------------------------------------
    //
    // For copies installed from Google Play: Play says whether a newer
    // version has reached this phone, downloads it in the background while
    // the camera stays usable (Play's "flexible" flow, after Play's own
    // confirmation), and installs it when the app asks (completeUpdate),
    // which restarts the app. Copies from the website never get here: Play
    // can't update an app it didn't install.

    private com.google.android.play.core.appupdate.AppUpdateManager appUpdates;
    private com.google.android.play.core.install.InstallStateUpdatedListener installListener;

    private com.google.android.play.core.appupdate.AppUpdateManager appUpdates() {
        if (appUpdates == null) {
            appUpdates = com.google.android.play.core.appupdate.AppUpdateManagerFactory.create(getContext());
        }
        return appUpdates;
    }

    private static String installStatusName(int s) {
        switch (s) {
            case com.google.android.play.core.install.model.InstallStatus.PENDING: return "pending";
            case com.google.android.play.core.install.model.InstallStatus.DOWNLOADING: return "downloading";
            case com.google.android.play.core.install.model.InstallStatus.DOWNLOADED: return "downloaded";
            case com.google.android.play.core.install.model.InstallStatus.INSTALLING: return "installing";
            case com.google.android.play.core.install.model.InstallStatus.INSTALLED: return "installed";
            case com.google.android.play.core.install.model.InstallStatus.FAILED: return "failed";
            case com.google.android.play.core.install.model.InstallStatus.CANCELED: return "canceled";
            default: return "none";
        }
    }

    private void listenForInstall() {
        if (installListener != null) return;
        installListener = state -> {
            JSObject ev = new JSObject();
            ev.put("status", installStatusName(state.installStatus()));
            ev.put("bytes", state.bytesDownloaded());
            ev.put("total", state.totalBytesToDownload());
            notifyListeners("playUpdate", ev);
        };
        appUpdates().registerListener(installListener);
    }

    /** Whether Play has a newer version for this phone, and how far along it is. */
    @PluginMethod
    public void playUpdateCheck(PluginCall call) {
        try {
            appUpdates().getAppUpdateInfo()
                .addOnSuccessListener(info -> {
                    int avail = info.updateAvailability();
                    JSObject out = new JSObject();
                    out.put("ok", true);
                    out.put("available",
                        avail == com.google.android.play.core.install.model.UpdateAvailability.UPDATE_AVAILABLE);
                    out.put("inProgress",
                        avail == com.google.android.play.core.install.model.UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS);
                    out.put("versionCode", info.availableVersionCode());
                    out.put("flexible", info.isUpdateTypeAllowed(
                        com.google.android.play.core.install.model.AppUpdateType.FLEXIBLE));
                    out.put("immediate", info.isUpdateTypeAllowed(
                        com.google.android.play.core.install.model.AppUpdateType.IMMEDIATE));
                    out.put("status", installStatusName(info.installStatus()));
                    out.put("bytes", info.bytesDownloaded());
                    out.put("total", info.totalBytesToDownload());
                    Integer stale = info.clientVersionStalenessDays();
                    if (stale != null) out.put("staleDays", stale);
                    // a download already under way (started before the app
                    // last closed) keeps reporting
                    if (info.installStatus() == com.google.android.play.core.install.model.InstallStatus.DOWNLOADING
                            || info.installStatus() == com.google.android.play.core.install.model.InstallStatus.PENDING) {
                        listenForInstall();
                    }
                    call.resolve(out);
                })
                .addOnFailureListener(e -> {
                    // no Play Store, not signed in, or not installed by Play
                    JSObject out = new JSObject();
                    out.put("ok", false);
                    out.put("error", String.valueOf(e.getMessage()));
                    call.resolve(out);
                });
        } catch (Exception e) {
            JSObject out = new JSObject();
            out.put("ok", false);
            out.put("error", String.valueOf(e.getMessage()));
            call.resolve(out);
        }
    }

    /**
     * Play's update dialog. Flexible where Play allows it (the download
     * runs in the background and the app says when to install), else
     * immediate (Play's full screen until the new version opens).
     * Resolves with what the person chose: "accepted", "canceled" or
     * "failed".
     */
    @PluginMethod
    public void playUpdateStart(PluginCall call) {
        if (getActivity() == null) {
            call.reject("no activity");
            return;
        }
        try {
            appUpdates().getAppUpdateInfo()
                .addOnSuccessListener(info -> {
                    int avail = info.updateAvailability();
                    boolean flexible = info.isUpdateTypeAllowed(
                        com.google.android.play.core.install.model.AppUpdateType.FLEXIBLE);
                    boolean immediate = info.isUpdateTypeAllowed(
                        com.google.android.play.core.install.model.AppUpdateType.IMMEDIATE);
                    if (avail == com.google.android.play.core.install.model.UpdateAvailability.UPDATE_NOT_AVAILABLE
                            || avail == com.google.android.play.core.install.model.UpdateAvailability.UNKNOWN
                            || !(flexible || immediate)) {
                        JSObject out = new JSObject();
                        out.put("ok", false);
                        out.put("result", "unavailable");
                        call.resolve(out);
                        return;
                    }
                    int type = flexible
                        ? com.google.android.play.core.install.model.AppUpdateType.FLEXIBLE
                        : com.google.android.play.core.install.model.AppUpdateType.IMMEDIATE;
                    if (type == com.google.android.play.core.install.model.AppUpdateType.FLEXIBLE) listenForInstall();
                    appUpdates().startUpdateFlow(info, getActivity(),
                            com.google.android.play.core.appupdate.AppUpdateOptions.defaultOptions(type))
                        .addOnSuccessListener(code -> {
                            JSObject out = new JSObject();
                            out.put("ok", true);
                            out.put("type", flexible ? "flexible" : "immediate");
                            out.put("result",
                                code == android.app.Activity.RESULT_OK ? "accepted"
                                    : code == android.app.Activity.RESULT_CANCELED ? "canceled"
                                    : "failed");
                            call.resolve(out);
                        })
                        .addOnFailureListener(e -> {
                            JSObject out = new JSObject();
                            out.put("ok", false);
                            out.put("result", "failed");
                            out.put("error", String.valueOf(e.getMessage()));
                            call.resolve(out);
                        });
                })
                .addOnFailureListener(e -> {
                    JSObject out = new JSObject();
                    out.put("ok", false);
                    out.put("result", "failed");
                    out.put("error", String.valueOf(e.getMessage()));
                    call.resolve(out);
                });
        } catch (Exception e) {
            JSObject out = new JSObject();
            out.put("ok", false);
            out.put("result", "failed");
            out.put("error", String.valueOf(e.getMessage()));
            call.resolve(out);
        }
    }

    /** Install the downloaded update; Play restarts the app on the new version. */
    @PluginMethod
    public void playUpdateComplete(PluginCall call) {
        try {
            appUpdates().completeUpdate()
                .addOnSuccessListener(v -> {
                    JSObject out = new JSObject();
                    out.put("ok", true);
                    call.resolve(out);
                })
                .addOnFailureListener(e -> {
                    JSObject out = new JSObject();
                    out.put("ok", false);
                    out.put("error", String.valueOf(e.getMessage()));
                    call.resolve(out);
                });
        } catch (Exception e) {
            JSObject out = new JSObject();
            out.put("ok", false);
            call.resolve(out);
        }
    }

    @Override
    protected void handleOnDestroy() {
        if (installListener != null && appUpdates != null) {
            try {
                appUpdates.unregisterListener(installListener);
            } catch (Exception ignored) {
                // going away anyway
            }
            installListener = null;
        }
        super.handleOnDestroy();
    }

    // ---- streamed gallery save -------------------------------------------

    private static class PendingSave {
        OutputStream stream;
        Uri mediaStoreItem; // API 29+ path
        File legacyFile;    // API < 29 path
        String mime;
    }

    private final Map<String, PendingSave> saves = new HashMap<>();

    @PluginMethod
    public void saveToGalleryBegin(PluginCall call) {
        final String filename = call.getString("filename", "gpscam.bin");
        final String mime = call.getString("mime", "application/octet-stream");
        final Context ctx = getContext();
        JSObject out = new JSObject();
        try {
            PendingSave ps = new PendingSave();
            ps.mime = mime;
            boolean isVideo = mime.startsWith("video/");
            if (Build.VERSION.SDK_INT >= 29) {
                Uri collection = isVideo
                    ? MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                    : MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
                values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                values.put(MediaStore.MediaColumns.RELATIVE_PATH,
                    Environment.DIRECTORY_DCIM + "/GPS Camera");
                values.put(MediaStore.MediaColumns.IS_PENDING, 1);
                ps.mediaStoreItem = ctx.getContentResolver().insert(collection, values);
                if (ps.mediaStoreItem == null) throw new IllegalStateException("insert failed");
                ps.stream = ctx.getContentResolver().openOutputStream(ps.mediaStoreItem);
                if (ps.stream == null) throw new IllegalStateException("no stream");
            } else {
                File dir = new File(
                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM),
                    "GPS Camera");
                if (!dir.exists() && !dir.mkdirs())
                    throw new IllegalStateException("mkdir failed");
                ps.legacyFile = new File(dir, filename);
                ps.stream = new FileOutputStream(ps.legacyFile);
            }
            String id = UUID.randomUUID().toString();
            synchronized (saves) {
                saves.put(id, ps);
            }
            out.put("ok", true);
            out.put("id", id);
            call.resolve(out);
        } catch (Exception e) {
            out.put("ok", false);
            call.resolve(out);
        }
    }

    @PluginMethod
    public void saveToGalleryChunk(PluginCall call) {
        final String id = call.getString("id", "");
        final String base64 = call.getString("base64", "");
        JSObject out = new JSObject();
        PendingSave ps;
        synchronized (saves) {
            ps = saves.get(id);
        }
        if (ps == null) {
            out.put("ok", false);
            call.resolve(out);
            return;
        }
        try {
            byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
            synchronized (ps) {
                ps.stream.write(bytes);
            }
            out.put("ok", true);
            call.resolve(out);
        } catch (Exception e) {
            abort(id, ps);
            out.put("ok", false);
            call.resolve(out);
        }
    }

    @PluginMethod
    public void saveToGalleryEnd(PluginCall call) {
        final String id = call.getString("id", "");
        final Context ctx = getContext();
        JSObject out = new JSObject();
        PendingSave ps;
        synchronized (saves) {
            ps = saves.remove(id);
        }
        if (ps == null) {
            out.put("ok", false);
            call.resolve(out);
            return;
        }
        try {
            ps.stream.close();
            if (ps.mediaStoreItem != null) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.IS_PENDING, 0);
                ctx.getContentResolver().update(ps.mediaStoreItem, values, null, null);
            } else if (ps.legacyFile != null) {
                MediaScannerConnection.scanFile(
                    ctx,
                    new String[] { ps.legacyFile.getAbsolutePath() },
                    new String[] { ps.mime },
                    null);
            }
            out.put("ok", true);
            call.resolve(out);
        } catch (Exception e) {
            out.put("ok", false);
            call.resolve(out);
        }
    }

    @PluginMethod
    public void saveToGalleryAbort(PluginCall call) {
        final String id = call.getString("id", "");
        PendingSave ps;
        synchronized (saves) {
            ps = saves.remove(id);
        }
        if (ps != null) abort(id, ps);
        JSObject out = new JSObject();
        out.put("ok", true);
        call.resolve(out);
    }

    private void abort(String id, PendingSave ps) {
        synchronized (saves) {
            saves.remove(id);
        }
        try {
            ps.stream.close();
        } catch (Exception ignored) {
        }
        try {
            if (ps.mediaStoreItem != null) {
                getContext().getContentResolver().delete(ps.mediaStoreItem, null, null);
            } else if (ps.legacyFile != null && ps.legacyFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                ps.legacyFile.delete();
            }
        } catch (Exception ignored) {
        }
    }

    // ---- streamed native share (Android share sheet) --------------------
    // A WebView's navigator.share() cannot attach files, so shares fell
    // back to a silent re-save. This writes the file to the app cache in
    // chunks (bounded memory) then fires ACTION_SEND via the FileProvider.

    private static class PendingShare {
        FileOutputStream stream;
        File file;
        String mime;
    }

    private final Map<String, PendingShare> shares = new HashMap<>();

    @PluginMethod
    public void shareBegin(PluginCall call) {
        final String filename = call.getString("filename", "gpscam.bin");
        final String mime = call.getString("mime", "application/octet-stream");
        JSObject out = new JSObject();
        try {
            File dir = new File(getContext().getCacheDir(), "share");
            if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("mkdir");
            PendingShare ps = new PendingShare();
            ps.mime = mime;
            ps.file = new File(dir, filename);
            ps.stream = new FileOutputStream(ps.file);
            String id = UUID.randomUUID().toString();
            synchronized (shares) {
                shares.put(id, ps);
            }
            out.put("ok", true);
            out.put("id", id);
            call.resolve(out);
        } catch (Exception e) {
            out.put("ok", false);
            call.resolve(out);
        }
    }

    @PluginMethod
    public void shareChunk(PluginCall call) {
        final String id = call.getString("id", "");
        final String base64 = call.getString("base64", "");
        JSObject out = new JSObject();
        PendingShare ps;
        synchronized (shares) {
            ps = shares.get(id);
        }
        if (ps == null) {
            out.put("ok", false);
            call.resolve(out);
            return;
        }
        try {
            synchronized (ps) {
                ps.stream.write(Base64.decode(base64, Base64.DEFAULT));
            }
            out.put("ok", true);
            call.resolve(out);
        } catch (Exception e) {
            out.put("ok", false);
            call.resolve(out);
        }
    }

    @PluginMethod
    public void shareEnd(PluginCall call) {
        final String id = call.getString("id", "");
        final String text = call.getString("text", "");
        final Context ctx = getContext();
        JSObject out = new JSObject();
        PendingShare ps;
        synchronized (shares) {
            ps = shares.remove(id);
        }
        if (ps == null) {
            out.put("ok", false);
            call.resolve(out);
            return;
        }
        try {
            ps.stream.close();
            Uri uri = FileProvider.getUriForFile(
                ctx, ctx.getPackageName() + ".fileprovider", ps.file);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType(ps.mime);
            send.putExtra(Intent.EXTRA_STREAM, uri);
            if (text != null && !text.isEmpty()) {
                send.putExtra(Intent.EXTRA_TEXT, text);
            }
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, "Share");
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(chooser);
            out.put("ok", true);
            call.resolve(out);
        } catch (Exception e) {
            out.put("ok", false);
            call.resolve(out);
        }
    }

    // ---- media-folder access (Storage Access Framework) ----------------
    //
    // Re-importing the user's own photos after a reinstall needs to READ
    // DCIM/GPS Camera. MediaStore only lets an app read files it still
    // owns, and a reinstalled app owns nothing it wrote before — so that
    // path would require READ_MEDIA_IMAGES, a dangerous permission that
    // also drags in Google Play's Photo and Video Permissions declaration.
    //
    // SAF avoids both: the user points at the folder ONCE, we take a
    // persistable grant, and from then on the app can list and read that
    // one folder across restarts and reinstalls — with no permission in
    // the manifest and nothing to declare. Access is exactly as narrow as
    // the user chose, which is also the honest thing for this app.

    private static final String PREFS = "gpscam";
    private static final String KEY_TREE = "media-folder-uri";

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** The remembered folder, or null when it was never chosen/revoked. */
    private Uri treeUri() {
        String saved = prefs().getString(KEY_TREE, null);
        if (saved == null) return null;
        Uri uri = Uri.parse(saved);
        // the grant can be revoked from Settings; verify rather than assume
        for (android.content.UriPermission p : getContext().getContentResolver()
                .getPersistedUriPermissions()) {
            if (p.getUri().equals(uri) && p.isReadPermission()) return uri;
        }
        return null;
    }

    @PluginMethod
    public void getMediaFolder(PluginCall call) {
        Uri uri = treeUri();
        JSObject out = new JSObject();
        out.put("ok", uri != null);
        if (uri != null) {
            out.put("uri", uri.toString());
            out.put("name", folderLabel(uri));
        }
        call.resolve(out);
    }

    private String folderLabel(Uri uri) {
        try {
            String id = DocumentsContract.getTreeDocumentId(uri);
            int colon = id.lastIndexOf(':');
            String path = colon >= 0 ? id.substring(colon + 1) : id;
            return path.isEmpty() ? "Selected folder" : path;
        } catch (Exception e) {
            return "Selected folder";
        }
    }

    @PluginMethod
    public void pickMediaFolder(PluginCall call) {
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            if (Build.VERSION.SDK_INT >= 26) {
                // open on DCIM so "GPS Camera" is one tap away rather than
                // leaving the user to find it from the storage root
                Uri hint = DocumentsContract.buildDocumentUri(
                    "com.android.externalstorage.documents", "primary:DCIM");
                intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, hint);
            }
            startActivityForResult(call, intent, "onFolderPicked");
        } catch (Exception e) {
            JSObject out = new JSObject();
            out.put("ok", false);
            out.put("error", String.valueOf(e.getMessage()));
            call.resolve(out);
        }
    }

    @ActivityCallback
    private void onFolderPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject out = new JSObject();
        Intent data = result.getData();
        Uri uri = data != null ? data.getData() : null;
        if (uri == null) {
            out.put("ok", false);
            out.put("cancelled", true);
            call.resolve(out);
            return;
        }
        try {
            getContext().getContentResolver().takePersistableUriPermission(
                uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            prefs().edit().putString(KEY_TREE, uri.toString()).apply();
            out.put("ok", true);
            out.put("uri", uri.toString());
            out.put("name", folderLabel(uri));
        } catch (Exception e) {
            out.put("ok", false);
            out.put("error", String.valueOf(e.getMessage()));
        }
        call.resolve(out);
    }

    @PluginMethod
    public void forgetMediaFolder(PluginCall call) {
        Uri uri = treeUri();
        if (uri != null) {
            try {
                getContext().getContentResolver().releasePersistableUriPermission(
                    uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (Exception ignored) { }
        }
        prefs().edit().remove(KEY_TREE).apply();
        JSObject out = new JSObject();
        out.put("ok", true);
        call.resolve(out);
    }

    /**
     * List the JPEGs in the chosen folder. Returns metadata only — name,
     * size and modified time — so the caller can decide what it still
     * needs BEFORE any bytes move across the bridge. With the app's
     * IMG_<date>_<time>_gpscam.jpg convention that is enough to skip
     * everything already imported without reading a single file.
     */
    @PluginMethod
    public void listMediaFolder(PluginCall call) {
        JSObject out = new JSObject();
        Uri tree = treeUri();
        if (tree == null) {
            out.put("ok", false);
            out.put("error", "no folder");
            call.resolve(out);
            return;
        }
        JSArray files = new JSArray();
        Cursor c = null;
        try {
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(
                tree, DocumentsContract.getTreeDocumentId(tree));
            c = getContext().getContentResolver().query(children, new String[] {
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
            }, null, null, null);
            while (c != null && c.moveToNext()) {
                String mime = c.getString(4);
                String name = c.getString(1);
                boolean isJpeg = (mime != null && mime.startsWith("image/"))
                    || (name != null && name.toLowerCase(Locale.US).endsWith(".jpg"))
                    || (name != null && name.toLowerCase(Locale.US).endsWith(".jpeg"));
                if (!isJpeg) continue;
                JSObject f = new JSObject();
                f.put("id", c.getString(0));
                f.put("name", name);
                f.put("size", c.getLong(2));
                f.put("modified", c.getLong(3));
                files.put(f);
            }
            out.put("ok", true);
            out.put("files", files);
        } catch (Exception e) {
            out.put("ok", false);
            out.put("error", String.valueOf(e.getMessage()));
        } finally {
            if (c != null) try { c.close(); } catch (Exception ignored) { }
        }
        call.resolve(out);
    }

    /**
     * Read one file from the chosen folder, base64 in a single reply.
     *
     * Photos are a few MB, which the bridge handles; anything larger than
     * the cap is refused rather than risking an OOM on a low-RAM phone —
     * the caller reports it as skipped.
     */
    private static final int MAX_READ_BYTES = 32 * 1024 * 1024;

    @PluginMethod
    public void readMediaFile(PluginCall call) {
        JSObject out = new JSObject();
        Uri tree = treeUri();
        String docId = call.getString("id", "");
        if (tree == null || docId == null || docId.isEmpty()) {
            out.put("ok", false);
            call.resolve(out);
            return;
        }
        InputStream in = null;
        try {
            Uri file = DocumentsContract.buildDocumentUriUsingTree(tree, docId);
            in = getContext().getContentResolver().openInputStream(file);
            if (in == null) throw new IllegalStateException("cannot open");
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[64 * 1024];
            int n;
            int total = 0;
            while ((n = in.read(chunk)) > 0) {
                total += n;
                if (total > MAX_READ_BYTES) throw new IllegalStateException("too large");
                buf.write(chunk, 0, n);
            }
            out.put("ok", true);
            out.put("base64", Base64.encodeToString(buf.toByteArray(), Base64.NO_WRAP));
        } catch (Exception e) {
            out.put("ok", false);
            out.put("error", String.valueOf(e.getMessage()));
        } finally {
            if (in != null) try { in.close(); } catch (Exception ignored) { }
        }
        call.resolve(out);
    }

    /**
     * Share several already-written files as one ACTION_SEND_MULTIPLE.
     *
     * Each file is streamed in through shareBegin/shareChunk exactly as a
     * single share is; this replaces the final shareEnd and fires one
     * chooser for the lot, so the user picks a target once instead of
     * once per photo.
     */
    @PluginMethod
    public void shareMany(PluginCall call) {
        final JSArray ids = call.getArray("ids");
        final String text = call.getString("text", "");
        final Context ctx = getContext();
        JSObject out = new JSObject();
        ArrayList<Uri> uris = new ArrayList<>();
        String mime = null;
        boolean mixed = false;
        try {
            List<Object> list = ids != null ? ids.toList() : null;
            if (list == null || list.isEmpty()) throw new IllegalStateException("no files");
            for (Object o : list) {
                String id = String.valueOf(o);
                PendingShare ps;
                synchronized (shares) {
                    ps = shares.remove(id);
                }
                if (ps == null) continue;
                ps.stream.close();
                uris.add(FileProvider.getUriForFile(
                    ctx, ctx.getPackageName() + ".fileprovider", ps.file));
                if (mime == null) mime = ps.mime;
                else if (!mime.equals(ps.mime)) mixed = true;
            }
            if (uris.isEmpty()) throw new IllegalStateException("nothing to share");
            Intent send = new Intent(Intent.ACTION_SEND_MULTIPLE);
            // photos and videos together have no single type; */* is what
            // every gallery app expects for a mixed batch
            send.setType(mixed || mime == null ? "*/*" : mime);
            send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
            if (text != null && !text.isEmpty()) {
                send.putExtra(Intent.EXTRA_TEXT, text);
            }
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, "Share");
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(chooser);
            out.put("ok", true);
        } catch (Exception e) {
            out.put("ok", false);
            out.put("error", String.valueOf(e.getMessage()));
        }
        call.resolve(out);
    }
}
