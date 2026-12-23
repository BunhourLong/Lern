import { verificationMediaSlotSchema, type VerificationMediaSlot } from '@lern/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { strings } from '../strings/strings';
import { captureError, verificationMediaKey, viewCapture } from './api';

const copy = strings.driverVerifications;

// Mounted only while the captures may be seen, so hiding them forgets "shown": no link is ever asked for without a click
export function Captures({ id, canView }: { id: string; canView: boolean }) {
  const [shown, setShown] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  return (
    <section>
      <h2 ref={heading} tabIndex={-1}>{copy.captures}</h2>
      {!canView ? <p>{copy.noMediaPermission}</p> : shown ? (
        <div className="captures">
          {verificationMediaSlotSchema.options.map((slot) => <Capture key={slot} id={id} slot={slot} />)}
        </div>
      ) : (
        <>
          <p>{copy.auditNotice}</p>
          <button
            className="auth-button"
            type="button"
            onClick={() => {
              heading.current?.focus();
              setShown(true);
            }}
          >
            {copy.showCaptures}
          </button>
        </>
      )}
    </section>
  );
}

function Capture({ id, slot }: { id: string; slot: VerificationMediaSlot }) {
  const client = useQueryClient();
  const captionId = useId();
  const figure = useRef<HTMLElement>(null);
  const [large, setLarge] = useState(false);
  // The link that failed to load, by the time it arrived: a newer one has a newer time
  const [brokenAt, setBrokenAt] = useState(0);
  // A grant is a query: StrictMode can't ask twice, and sign-out and 401 evict it with everything else
  const view = useQuery({
    queryKey: verificationMediaKey(id, slot),
    queryFn: () => viewCapture(client, id, slot),
    networkMode: 'always',
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const failure = view.isError ? captureError(view.error) : null;
  const broken = !!view.data && brokenAt === view.dataUpdatedAt;
  const video = slot === 'selfie_video';

  function ask() {
    figure.current?.focus();
    void view.refetch({ cancelRefetch: false });
  }

  function content() {
    // Before everything else: the old data survives a refetch, and drawing it would request the dead link again
    if (view.isFetching) return <p role="status">{copy.loadingCapture}</p>;
    if (failure || broken) {
      return (
        <>
          <p role="alert">{failure?.message ?? copy.brokenCapture}</p>
          {(!failure || failure.retry) && (
            <button className="auth-button" type="button" aria-describedby={captionId} onClick={ask}>
              {failure ? copy.retry : copy.newLink}
            </button>
          )}
        </>
      );
    }
    if (!view.data) return null;
    const onError = () => setBrokenAt(view.dataUpdatedAt);
    if (video) {
      return (
        <video
          src={view.data.url}
          aria-label={copy.alts[slot]}
          controls
          controlsList="nodownload"
          playsInline
          preload="metadata"
          onError={onError}
        />
      );
    }
    return (
      <>
        <img src={view.data.url} alt={copy.alts[slot]} onError={onError} />
        <button
          className="auth-button"
          type="button"
          aria-pressed={large}
          aria-describedby={captionId}
          onClick={() => setLarge(!large)}
        >
          {copy.enlarge}
        </button>
      </>
    );
  }

  return (
    <figure ref={figure} className={large ? 'capture is-large' : 'capture'} aria-labelledby={captionId} tabIndex={-1}>
      <figcaption id={captionId}>{copy.slots[slot]}</figcaption>
      {content()}
    </figure>
  );
}
