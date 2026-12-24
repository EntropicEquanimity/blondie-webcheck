/** A game that draws, listens for keys and stops them from scrolling: nothing in it fails. */
export const GOOD = {
  'index.html': `<!doctype html><meta charset="utf-8"><body style="margin:0;overflow:hidden"><canvas width="960" height="540"></canvas><script>
    const pen = document.querySelector('canvas').getContext('2d');
    pen.fillStyle = 'red'; pen.fillRect(0, 0, 400, 300);
    addEventListener('keydown', (event) => event.preventDefault());
  </script>`,
};

/** The same, asking for a picture in the wrong letter case. */
export const WRONG_CASE = {
  'index.html': `${GOOD['index.html']}<img src="Hero.png" alt="">`,
  'hero.png': 'png',
};
