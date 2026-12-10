// The legacy color was #ff0000 — kept here only as a note.
/* Block comment mentioning #abcdef and rgb(1, 2, 3)
   across lines with #fff */
const docs = 'https://example.com/docs//guide#fff';
class Store {
  #def = 1;
  get value() { return this.#def; }
}
export function Button() {
  return (
    <button
      className="outline-none
        focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
      style={{ color: 'var(--color-text-primary, #111)' }}
    >
      Save API key
    </button>
  );
}
const bg = { backgroundImage: 'url(/img/hero.png#abc)' };
