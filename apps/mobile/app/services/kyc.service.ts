import {
  type DriverVerificationAttempt,
  driverVerificationAttemptSchema,
  submitDriverVerificationSchema,
  VERIFICATION_MEDIA_RULES,
  type VerificationMediaSlot,
  verificationMediaSlotSchema,
} from '@lern/contracts';
import type { StoreApi } from 'zustand/vanilla';
import { emptyKyc, type KycSlot, type KycState } from '../stores/kyc.store';
import { uuid } from '../utils/uuid';
import { type Api, ApiError } from './api.service';
import type { CaptureFiles } from './capture-files.service';

export type KycDeps = {
  api: Api;
  files: CaptureFiles;
  store: StoreApi<KycState>;
  live: () => () => boolean; // core's sign-out epoch
  refreshProfile: () => Promise<unknown>;
  now: () => number;
};

export type Capture = { uri: string; type: string; licenceQrText?: string };

// Saved beside the captures, so a restart carries on where it stopped
type Manifest = {
  userId: string;
  savedAt: number;
  attempt: DriverVerificationAttempt;
  slots: Partial<
    Record<
      VerificationMediaSlot,
      { type: string; key: string; uploaded: boolean }
    >
  >;
  licenceQrText?: string;
};

const SLOTS = verificationMediaSlotSchema.options;
// The server refused these bytes: sending them again can't help
const REFUSED = [400, 413, 415, 422];

const attemptIn = (body: unknown) =>
  driverVerificationAttemptSchema.safeParse(
    (body as { attempt?: unknown } | null)?.attempt,
  ).data;

function errorCode({ status, body }: ApiError): string {
  if (!status) return 'OFFLINE';
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : `HTTP_${status}`;
}

// The identity check without a screen: it holds the captures until the server has them, and the server decides
export function createKyc({
  api,
  files,
  store,
  live,
  refreshProfile,
  now,
}: KycDeps) {
  let userId: string | undefined;
  let manifest: Manifest | undefined; // only while an attempt is open
  let sending: { slot: VerificationMediaSlot; abort: AbortController };
  let run: { current: () => boolean; done: Promise<void> } | undefined;
  // A GET numbered up to `newest` is older than what was applied since it was sent
  let requests = 0;
  let newest = 0;

  const save = () => files.writeManifest(JSON.stringify(manifest));
  const setSlot = (
    slot: VerificationMediaSlot,
    status: KycSlot['status'],
    error: string | null = null,
  ) =>
    store.setState(s => ({ slots: { ...s.slots, [slot]: { status, error } } }));
  // Device clock at both ends, and only to delete old photos: the server decides what is still open
  const expired = ({ savedAt, attempt }: Manifest) =>
    now() - savedAt >
    Date.parse(attempt.expiresAt) - Date.parse(attempt.createdAt);

  // What a killed capture left in the camera's folder
  function sweep() {
    try {
      files.sweepCamera();
    } catch {}
  }

  function drop() {
    sending?.abort.abort();
    manifest = undefined;
    try {
      files.wipe();
    } catch {
      // Never blocks sign-out; the next open or clear tries again
    }
    sweep();
    store.setState(emptyKyc());
  }

  // Throws or returns undefined for a manifest that can't be trusted
  function load(): Manifest | undefined {
    const saved = JSON.parse(files.readManifest() ?? 'null') as Manifest | null;
    const attempt = driverVerificationAttemptSchema.safeParse(
      saved?.attempt,
    ).data;
    if (
      !saved ||
      typeof saved.userId !== 'string' ||
      typeof saved.savedAt !== 'number' ||
      attempt?.status !== 'pending_capture'
    )
      return;
    for (const slot of SLOTS) {
      const entry = saved.slots[slot];
      if (!entry) continue;
      if (
        typeof entry.type !== 'string' ||
        typeof entry.key !== 'string' ||
        typeof entry.uploaded !== 'boolean'
      )
        return;
      // The app died in the middle of a capture: take it again
      if (!entry.uploaded && !files.size(slot)) delete saved.slots[slot];
    }
    return saved;
  }

  // Anything but the same open attempt takes the captures with it
  function apply(attempt: DriverVerificationAttempt | null) {
    if (!userId) return;
    const open = attempt?.status === 'pending_capture' ? attempt : undefined;
    if (!open || open.id !== manifest?.attempt.id) {
      drop();
      if (open) manifest = { userId, savedAt: now(), attempt: open, slots: {} };
    } else manifest.attempt = open;
    if (manifest) save();
    store.setState({ attempt });
  }

  // The answer to a start or a submit: newer than any GET still on its way
  function decided(attempt: DriverVerificationAttempt) {
    newest = ++requests;
    apply(attempt);
  }

  // Must not wait for upload(): upload() calls this
  async function reload() {
    const current = live();
    const request = ++requests;
    let attempt: DriverVerificationAttempt | null;
    try {
      attempt = await api.verification();
    } catch {
      return; // offline or a server failure keeps what is here
    }
    if (!current() || request <= newest) return;
    newest = request;
    apply(attempt);
  }

  // Saves, then deletes, what the server already has. A file system error is tried again by the next run
  function tidy() {
    for (const slot of SLOTS)
      try {
        if (manifest?.slots[slot]?.uploaded && files.size(slot)) {
          save();
          files.remove(slot);
        }
      } catch {}
  }

  // Sends the waiting captures one at a time, until none is left or a failure worth retrying stops it
  async function drain(current: () => boolean) {
    for (;;) {
      tidy();
      const slot = SLOTS.find(s => manifest?.slots[s]?.uploaded === false);
      if (!manifest || !slot) return;
      const { type, key } = manifest.slots[slot]!;
      if (!files.size(slot)) {
        delete manifest.slots[slot];
        setSlot(slot, 'empty'); // first: save() can throw
        save();
        continue;
      }
      const abort = new AbortController();
      sending = { slot, abort };
      setSlot(slot, 'uploading');
      let failure: ApiError | undefined;
      try {
        await api.uploadCapture(
          manifest.attempt.id,
          slot,
          type,
          key,
          abort.signal,
          (url, init) => files.upload(slot, url, init),
        );
      } catch (err) {
        failure = err as ApiError;
      }
      if (!current()) return;
      // Retaken or dropped while it was sent: this answer is about the old bytes
      const entry = manifest?.slots[slot];
      if (entry?.key !== key) continue;
      if (!failure) {
        entry.uploaded = true; // tidy() saves that and deletes the file
        setSlot(slot, 'uploaded');
        continue;
      }
      const code = errorCode(failure);
      if (REFUSED.includes(failure.status)) {
        delete manifest!.slots[slot];
        setSlot(slot, 'empty', code); // first: the file system calls can throw
        files.remove(slot);
        save();
        continue; // only this capture was refused: the next one can still go
      }
      setSlot(slot, 'waiting', code);
      if (failure.status === 404 || code === 'VERIFICATION_NOT_OPEN')
        await reload();
      return;
    }
  }

  // One run at a time; a run from before a sign-out is dead and doesn't count
  function upload(): Promise<void> {
    if (run?.current()) return run.done;
    const current = live();
    const next = {
      current,
      // A file system error leaves the capture waiting for the next try
      done: drain(current)
        .catch(() => undefined)
        .finally(() => {
          if (run === next) run = undefined;
        }),
    };
    run = next;
    return next.done;
  }

  // The server no longer has a capture this phone already deleted: only a new one fills the slot
  function retakeMissing(attemptId: string, body: unknown) {
    const { missing } = (body ?? {}) as { missing?: unknown };
    if (manifest?.attempt.id !== attemptId || !Array.isArray(missing)) return;
    for (const slot of SLOTS)
      if (missing.includes(slot) && manifest.slots[slot]?.uploaded) {
        delete manifest.slots[slot];
        setSlot(slot, 'empty');
      }
    save();
  }

  return {
    // Local only. Another user's, unreadable or old captures are deleted
    open(id: string): void {
      if (userId === id) return; // already loaded, and an upload may be running
      userId = id;
      sweep(); // not on the early return above: a capture may be running
      let saved: Manifest | undefined;
      try {
        saved = load();
      } catch {}
      if (saved?.userId !== id || expired(saved)) return drop();
      manifest = saved;
      const { attempt, slots, licenceQrText } = saved;
      store.setState({ attempt, hasLicenceQr: licenceQrText !== undefined });
      for (const slot of SLOTS) {
        const entry = slots[slot];
        if (entry) setSlot(slot, entry.uploaded ? 'uploaded' : 'waiting');
      }
    },

    async refresh(): Promise<void> {
      if (manifest && expired(manifest)) drop();
      await reload();
      await upload();
    },

    async start(): Promise<void> {
      const current = live();
      let attempt: DriverVerificationAttempt;
      try {
        attempt = await api.startVerification();
      } catch (err) {
        if (!(err instanceof ApiError) || err.status !== 409) throw err;
        // A lost answer: the retry is refused, with the open attempt
        const open = attemptIn(err.body);
        if (!open) {
          // Staff may have decided or suspended meanwhile
          if (current()) await refreshProfile();
          throw err;
        }
        attempt = open;
      }
      if (!current()) return;
      decided(attempt);
      if (attempt.status === 'approved') await refreshProfile();
    },

    // false = not kept (the camera's file is deleted): wrong attempt, signed out, or a size the server refuses
    addCapture(
      attemptId: string,
      slot: VerificationMediaSlot,
      { uri, type, licenceQrText }: Capture,
    ): boolean {
      if (manifest?.attempt.id !== attemptId) {
        files.discard(uri);
        return false;
      }
      if (sending?.slot === slot) sending.abort.abort();
      try {
        // Keep this order: dying at any step leaves no file (capture again), never old bytes under the new key
        files.remove(slot);
        manifest.slots[slot] = { type, key: uuid(), uploaded: false };
        if (slot === 'driving_licence') {
          // Text the server would refuse is dropped, the photo stays
          manifest.licenceQrText = submitDriverVerificationSchema.safeParse({
            licenceQrText,
          }).data?.licenceQrText;
          store.setState({
            hasLicenceQr: manifest.licenceQrText !== undefined,
          });
        }
        save();
        files.keep(slot, uri);
        const size = files.size(slot);
        if (!size || size > VERIFICATION_MEDIA_RULES[slot].maxBytes) {
          files.remove(slot);
          delete manifest.slots[slot];
          save();
          setSlot(slot, 'empty', size ? 'MEDIA_TOO_LARGE' : 'MEDIA_EMPTY');
          return false;
        }
      } catch (err) {
        // The camera's file is outside the capture folder, where no wipe reaches it
        try {
          files.discard(uri);
        } catch {}
        delete manifest.slots[slot];
        setSlot(slot, 'empty');
        try {
          files.remove(slot);
        } catch {}
        try {
          save();
        } catch {}
        throw err;
      }
      setSlot(slot, 'waiting');
      upload();
      return true;
    },

    upload, // also the retry action

    async submit(): Promise<void> {
      // Taken before the upload: a sign-out during it must not send the next account's attempt
      const current = live();
      const id = manifest?.attempt.id;
      await upload();
      if (!current()) return;
      if (!manifest || manifest.attempt.id !== id) {
        // Nothing to post. Quiet only if this attempt is already with the reviewers
        const { attempt: seen } = store.getState();
        if (seen?.id === id && seen?.status === 'submitted') return;
        throw new ApiError(409, { code: 'VERIFICATION_NOT_OPEN' });
      }
      // Otherwise the server would submit an older capture, and the retake would be wiped with the rest
      const { slots, licenceQrText } = manifest;
      const missing = SLOTS.filter(slot => !slots[slot]?.uploaded);
      if (missing.length)
        throw new ApiError(409, {
          code: 'VERIFICATION_MEDIA_INCOMPLETE',
          missing,
        });
      let attempt: DriverVerificationAttempt;
      try {
        attempt = await api.submitVerification(id, { licenceQrText });
      } catch (err) {
        if (!current() || !(err instanceof ApiError) || err.status !== 409)
          throw err;
        const closed = attemptIn(err.body);
        if (closed && closed.status !== 'pending_capture') decided(closed);
        else retakeMissing(id, err.body);
        await refreshProfile();
        // Submitted already = the answer to an earlier submit was lost
        if (closed?.status === 'submitted') return;
        throw err;
      }
      if (!current()) return;
      decided(attempt);
      await refreshProfile();
    },

    // Sign-out, or the driver is no longer waiting for verification. Never throws
    clear(): void {
      userId = undefined;
      newest = ++requests;
      drop();
    },
  };
}
export type Kyc = ReturnType<typeof createKyc>;
