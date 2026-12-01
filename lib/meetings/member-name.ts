// The name a signed-in member is joined under when they do not type one.
//
// The green room's name field used to be empty for everybody who was not an
// invite-link guest, and `joinMeeting` falls back to "Participant" for an empty
// field -- so a member who pressed Join without typing was in the call, and in the
// transcript and the report, as "Participant". The identity is already in hand: it
// is the user the host check reads a moment earlier, so this costs no round trip.

/** What a sign-in provider or the sign-up form left on the account, best first. */
const METADATA_KEYS = ["full_name", "name", "display_name", "user_name"] as const;

/** The longest name the room shows; matches what the guest path stores. */
const MAX_NAME_LENGTH = 80;

/**
 * A usable display name out of an account's metadata, or "".
 *
 * Anything that is not a non-blank string is skipped rather than coerced: a
 * provider that puts an object or a number under one of these keys must not end up
 * in the field as "[object Object]".
 */
export function memberNameFromMetadata(metadata: unknown): string {
  if (!metadata || typeof metadata !== "object") return "";
  const bag = metadata as Record<string, unknown>;
  for (const key of METADATA_KEYS) {
    const value = bag[key];
    if (typeof value !== "string") continue;
    const name = value.replace(/\s+/g, " ").trim();
    if (name) return name.slice(0, MAX_NAME_LENGTH);
  }
  return "";
}

/**
 * The next value of the name field once an account name is known.
 *
 * Never replaces what is already there: the member may have started typing
 * before the lookup came back, and their own words win over a guess.
 */
export function withMemberName(current: string, known: string): string {
  return current.trim() ? current : known;
}
