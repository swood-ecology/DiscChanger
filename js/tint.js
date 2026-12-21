// Picks one color from an album cover so the page can take on the album's
// tint. Colorful pixels count more than greys, so a mostly black cover with a
// red title still reads as red. Returns [r, g, b] or null if the image can't
// be read.

const cache = new Map();

export function albumTint(url) {
  if (!url) return Promise.resolve(null);
  if (!cache.has(url)) cache.set(url, readTint(url));
  return cache.get(url);
}

function readTint(url) {
  return new Promise((resolve) => {
    const image = new Image();
    image.crossOrigin = "anonymous"; // Spotify's image CDN allows this
    image.decoding = "async";
    image.onerror = () => resolve(null);
    image.onload = () => {
      try {
        const size = 24;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context.drawImage(image, 0, 0, size, size);
        const { data } = context.getImageData(0, 0, size, size);

        let r = 0;
        let g = 0;
        let b = 0;
        let total = 0;
        for (let i = 0; i < data.length; i += 4) {
          const max = Math.max(data[i], data[i + 1], data[i + 2]);
          const min = Math.min(data[i], data[i + 1], data[i + 2]);
          const saturation = max === 0 ? 0 : (max - min) / max;
          const weight = 0.08 + saturation * saturation;
          r += data[i] * weight;
          g += data[i + 1] * weight;
          b += data[i + 2] * weight;
          total += weight;
        }
        resolve([Math.round(r / total), Math.round(g / total), Math.round(b / total)]);
      } catch {
        resolve(null); // the browser refused to read the image's pixels
      }
    };
    image.src = url;
  });
}
