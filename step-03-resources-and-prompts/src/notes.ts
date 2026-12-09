// The note model and every KV operation. All functions take the KV namespace as an
// argument and keep nothing at module level, so the Worker stays stateless: the
// notes live in Workers KV, which every copy of the Worker can read and write.
//
// KV layout
//   key:      note:<id>                       (id is 12 lowercase hex characters)
//   value:    the whole note as JSON
//   metadata: { title, createdAt }            (so listing needs no per-note read)
// The "note:" prefix lets us list only notes and leaves room for other key types.

export const NOTE_ID_PATTERN = /^[a-f0-9]{12}$/;
export const TITLE_MAX = 100;
export const BODY_MAX = 10_000;
export const LIST_LIMIT_DEFAULT = 10;
export const LIST_LIMIT_MAX = 50;
export const CURSOR_MAX = 1_024;

const KEY_PREFIX = "note:";

export interface Note {
  id: string;
  title: string;
  body: string;
  createdAt: string; // ISO 8601, UTC
}

export interface NoteSummary {
  id: string;
  title: string;
  createdAt: string;
}

export interface NotePage {
  notes: NoteSummary[];
  hasMore: boolean;
  nextCursor?: string;
}

const keyFor = (id: string): string => `${KEY_PREFIX}${id}`;

export async function createNote(
  kv: KVNamespace,
  input: { title: string; body: string },
): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID().replace(/-/g, "").slice(0, 12),
    title: input.title,
    body: input.body,
    createdAt: new Date().toISOString(),
  };
  const summary: NoteSummary = { id: note.id, title: note.title, createdAt: note.createdAt };
  await kv.put(keyFor(note.id), JSON.stringify(note), {
    metadata: { title: summary.title, createdAt: summary.createdAt },
  });
  return note;
}

// Thrown when a key exists but its value is not a readable note.
export class CorruptNoteError extends Error {
  constructor(readonly id: string) {
    super(`Note ${id} is stored in a form that cannot be read.`);
  }
}

export async function getNote(kv: KVNamespace, id: string): Promise<Note | null> {
  const text = await kv.get(keyFor(id));
  if (text === null) return null;
  try {
    return JSON.parse(text) as Note;
  } catch {
    throw new CorruptNoteError(id);
  }
}

export async function listNotes(
  kv: KVNamespace,
  options: { limit: number; cursor?: string },
): Promise<NotePage> {
  const page = await kv.list<{ title: string; createdAt: string }>({
    prefix: KEY_PREFIX,
    limit: options.limit,
    cursor: options.cursor,
  });

  const notes: NoteSummary[] = [];
  for (const key of page.keys) {
    if (!key.metadata) continue; // not a note we wrote
    notes.push({
      id: key.name.slice(KEY_PREFIX.length),
      title: key.metadata.title,
      createdAt: key.metadata.createdAt,
    });
  }

  // list_complete is the only reliable "no more" signal: a page can be empty
  // and still have more keys behind it.
  return page.list_complete
    ? { notes, hasMore: false }
    : { notes, hasMore: true, nextCursor: page.cursor };
}

// Returns false when there is no such note, so the tool can explain it.
export async function deleteNote(kv: KVNamespace, id: string): Promise<boolean> {
  const existing = await kv.get(keyFor(id));
  if (existing === null) return false;
  await kv.delete(keyFor(id));
  return true;
}
