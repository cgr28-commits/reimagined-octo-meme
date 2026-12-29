/**
 * Runs in the page. Reads wording the way a visitor sees it: every word's own rectangle (DOM Range), grouped into
 * the lines it is drawn on. Put on window so the other page functions can use it.
 */
export function installLineReader() {
  const drawn = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  window.__lines = {
    drawn,
    first: (selector) => [...document.querySelectorAll(selector)].find(drawn) || null,
    all: (selector) => [...document.querySelectorAll(selector)].filter(drawn),
    /** The part of an element its words may use: inside its padding and border. */
    box(el) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const left = r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
      const right = r.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
      return { left, right, width: right - left };
    },
    /** How wide some words are on one line, in the element's own font. */
    widthOf(el, words) {
      const probe = document.createElement('span');
      probe.textContent = words;
      probe.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;white-space:nowrap;';
      el.appendChild(probe);
      const width = probe.getBoundingClientRect().width;
      probe.remove();
      return width;
    },
    /** Each word with its rectangle, in reading order. Letters either side of a tag's edge with no space between are one word. */
    words(el) {
      const words = [];
      let joins = false;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        // Words kept for screen readers only (the "to" behind a two-way arrow) are not drawn, so they have no line.
        if (node.parentElement.closest('.sr-only')) { joins = false; continue; }
        const text = node.nodeValue;
        if (!/\S/.test(text)) { if (text.length) joins = false; continue; }
        const pattern = /\S+/g;
        for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
          const range = document.createRange();
          range.setStart(node, m.index);
          range.setEnd(node, m.index + m[0].length);
          const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
          if (!rects.length) continue;
          const middle = (r) => (r.top + r.bottom) / 2;
          const broken = rects.some((r) => Math.abs(middle(r) - middle(rects[0])) > rects[0].height / 2);
          const left = Math.min(...rects.map((r) => r.left));
          const right = Math.max(...rects.map((r) => r.right));
          // Letters that carry on from the last tag on the same line are the same word ("Ireland" + "."). After a
          // forced line break they start a new one.
          if (joins && m.index === 0 && words.length && Math.abs(middle(rects[0]) - (words[words.length - 1].top + words[words.length - 1].bottom) / 2) <= rects[0].height / 2) {
            const last = words[words.length - 1];
            last.text += m[0];
            last.right = Math.max(last.right, right);
            last.broken = last.broken || broken;
          } else words.push({ text: m[0], left, right, top: rects[0].top, bottom: rects[0].bottom, broken });
          joins = m.index + m[0].length === text.length;
        }
        if (/\s$/.test(text)) joins = false;
      }
      return words;
    },
    /** The lines those words sit on, top to bottom. Each word is given the number of its line. */
    lines(el) {
      const words = this.words(el);
      const lines = [];
      for (const word of words) {
        const middle = (word.top + word.bottom) / 2;
        let line = lines.find((l) => middle > l.top && middle < l.bottom);
        if (!line) { line = { top: word.top, bottom: word.bottom, left: word.left, right: word.right, words: [] }; lines.push(line); }
        line.words.push(word);
        line.left = Math.min(line.left, word.left);
        line.right = Math.max(line.right, word.right);
      }
      lines.sort((a, b) => a.top - b.top);
      lines.forEach((line, index) => line.words.forEach((word) => { word.line = index; }));
      return { words, lines: lines.map((line) => ({ text: line.words.map((w) => w.text).join(' '), left: line.left, right: line.right, count: line.words.length })) };
    },
    /** Which of the given phrases are split between lines. Words are compared without their commas and full stops. */
    split(words, phrases) {
      const plain = words.map((w) => w.text.replace(/[.,]+$/, ''));
      const found = [];
      for (const phrase of phrases) {
        const want = phrase.split(' ');
        for (let i = 0; i + want.length <= plain.length; i++) {
          if (want.every((w, k) => plain[i + k] === w) && words[i].line !== words[i + want.length - 1].line) found.push(phrase);
        }
      }
      return found;
    },
  };
}
