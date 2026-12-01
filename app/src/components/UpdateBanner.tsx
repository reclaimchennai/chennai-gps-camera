/**
 * "Version X is out" on the camera screen: one tap to the update (Play's
 * own update in the app, Play's page, or the APK), or "Later" for a few
 * days. While Play downloads it, how far along; once it has, Restart.
 * Out of the way of the shutter, gone while recording, and never over the
 * approximate-location warning, which matters more.
 */
import { useEffect, useState } from "react";
import { onUpdateOffer, snoozeUpdate, startUpdate, type UpdateOffer } from "../lib/update";

export function useUpdateOffer(): UpdateOffer | null {
  const [offer, setOffer] = useState<UpdateOffer | null>(null);
  useEffect(() => onUpdateOffer(setOffer), []);
  return offer;
}

/** The two lines that say where an update stands. */
export function updateText(o: UpdateOffer): { title: string; detail: string } {
  const name = o.versionName ? `Version ${o.versionName}` : "A new version";
  switch (o.stage) {
    case "downloading":
      return {
        title: o.progress != null ? `Downloading the update… ${Math.round(o.progress * 100)}%` : "Downloading the update…",
        detail: "Keep using the camera",
      };
    case "ready":
      return { title: "Update downloaded", detail: "Restart to finish — takes a few seconds" };
    case "installing":
      return { title: "Updating…", detail: "Saving your photos first, then the app restarts" };
    default:
      return {
        title: `${name} is out`,
        detail:
          o.via === "play"
            ? "Updates here — keep shooting while it downloads"
            : o.via === "store"
              ? "Update on Google Play"
              : "Download and install the new APK",
      };
  }
}

export function UpdateBanner({ hidden }: { hidden?: boolean }) {
  const offer = useUpdateOffer();
  if (!offer || hidden) return null;
  const { title, detail } = updateText(offer);
  const action = offer.stage === "offer" ? "Update" : offer.stage === "ready" ? "Restart" : null;
  return (
    <div className="update-banner" role="status">
      <span>
        {title}
        <small>{detail}</small>
        {offer.stage === "downloading" && offer.progress != null && (
          <i className="update-progress" style={{ width: `${Math.round(offer.progress * 100)}%` }} />
        )}
      </span>
      {action && (
        <button type="button" className="update-go" onClick={() => void startUpdate(offer)}>
          {action}
        </button>
      )}
      {offer.stage !== "installing" && (
        <button type="button" className="update-later" onClick={snoozeUpdate} aria-label={offer.stage === "downloading" ? "Hide" : "Remind me later"}>
          {offer.stage === "downloading" ? "Hide" : "Later"}
        </button>
      )}
    </div>
  );
}
