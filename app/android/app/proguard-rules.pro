# Rules for R8 in release builds (app/build.gradle minifyEnabled).
#
# Capacitor's own rules (node_modules/@capacitor/android) keep every
# Plugin subclass whole, so NativeBridgePlugin and NativeCameraPlugin keep
# their method names, which the WebView calls by name.

# Readable stack traces in Play's crash reports (the AAB carries the
# mapping file); the source file name itself is hidden.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# Capacitor reads its annotations at runtime: @CapacitorPlugin's
# permissions, @PluginMethod, @Permission. R8's full mode strips an
# annotation unless its type is kept, and then Plugin.getPermissionState
# hits a null annotation and the app crashes on start (seen on 1.56.1's
# first build). Capacitor itself is ~70 of ~3000 classes, so it is kept
# whole rather than rule by rule.
-keepattributes RuntimeVisibleAnnotations,RuntimeVisibleParameterAnnotations,AnnotationDefault
-keep class com.getcapacitor.** { *; }
-keep interface com.getcapacitor.** { *; }
