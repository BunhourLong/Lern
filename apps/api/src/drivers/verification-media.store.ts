// Where verification captures live: a private bucket (s3) or a private local directory (development and test).
// Abstract class rather than interface: Nest injects it by this token. Keys are server-generated and never sent to
// clients. Every call honours `signal`, so a stalled store can't hold a request or the sweep forever.
export abstract class VerificationMediaStore {
  abstract put(key: string, bytes: Buffer, contentType: string, signal: AbortSignal): Promise<void>;
  // undefined = no such object; any other failure throws
  abstract get(key: string, signal: AbortSignal): Promise<Buffer | undefined>;
  // A missing object counts as deleted
  abstract delete(key: string, signal: AbortSignal): Promise<void>;
}
