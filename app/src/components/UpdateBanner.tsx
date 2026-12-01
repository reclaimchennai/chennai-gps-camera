/**
 * "Version X is out" on the camera screen: one tap to the update (Play's
 * page, or the APK), or "Later" for a few days. Out of the way of the
 * shutter, gone while recording, and never over the approximate-location
 * warning, which matters more.
 */
import { useEffect, useState } from "react";
import { onUpdateOffer, snoozeUpdate, startUpdate, type UpdateOffer } from "../lib/update";

export function useUpdateOffer(): UpdateOffer | null {
  const [offer, setOffer] = useState<UpdateOffer | null>(null);
  useEffect(() => onUpdateOffer(setOffer), []);
  return offer;
}

export function UpdateBanner({ hidden }: { hidden?: boolean }) {
  const offer = useUpdateOffer();
  if (!offer || hidden) return null;
  return (
    <div className="update-banner" role="status">
      <span>
        Version {offer.versionName} is out
        <small>{offer.fromPlay ? "Update on Google Play" : "Download and install the new APK"}</small>
      </span>
      <button type="button" className="update-go" onClick={() => void startUpdate(offer)}>
        Update
      </button>
      <button type="button" className="update-later" onClick={snoozeUpdate} aria-label="Remind me later">
        Later
      </button>
    </div>
  );
}
