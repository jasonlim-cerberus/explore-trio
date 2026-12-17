const card = document.getElementById('memory-card');
const frame = card.parentElement;
const message = document.getElementById('guide-message');
const copy = document.getElementById('guide-copy');
const download = document.getElementById('guide-download');

function fitTable() {
  if (card.classList.contains('with-subsections')) {
    card.style.transform = 'none';
    frame.style.height = 'auto';
    return;
  }
  const availableHeight = window.innerHeight - frame.getBoundingClientRect().top - 12;
  const scale = Math.min(1, frame.clientWidth / card.offsetWidth, Math.max(220, availableHeight) / card.offsetHeight);
  const left = (frame.clientWidth - card.offsetWidth * scale) / 2;
  card.style.transform = 'translateX(' + left + 'px) scale(' + scale + ')';
  frame.style.height = Math.ceil(card.offsetHeight * scale) + 'px';
}

new ResizeObserver(fitTable).observe(card);
window.addEventListener('resize', fitTable);
fitTable();

async function renderPng() {
  await import('/vendor/html2canvas.min.js');
  await document.fonts.ready;
  const canvas = await window.html2canvas(card, {
    scale: 2, windowWidth: 1280, windowHeight: 900,
    backgroundColor: getComputedStyle(card).backgroundColor, logging: false,
    onclone(doc, clone) {
      clone.style.transform = 'none';
      clone.style.width = '1080px';
      clone.parentElement.style.cssText = 'height:auto;overflow:visible';
    },
  });
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new Error('PNG unavailable'));
  }, 'image/png'));
}

function downloadPng(blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = card.dataset.filename || 'trio-memory-tests.png';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function exportTable(toClipboard) {
  copy.disabled = download.disabled = true;
  message.textContent = 'Preparing image…';
  try {
    const png = renderPng();
    if (toClipboard && navigator.clipboard?.write && window.ClipboardItem) {
      try {
        await navigator.clipboard.write([new ClipboardItem({'image/png': png})]);
        message.textContent = 'Copied. Paste into Slack.';
        return;
      } catch {
        // Some browsers block clipboard writes. Offer the same PNG as a download.
      }
    }
    downloadPng(await png);
    message.textContent = toClipboard ? 'Clipboard unavailable. PNG downloaded.' : 'PNG downloaded.';
  } catch {
    message.textContent = 'Couldn’t export the image. Try again.';
  } finally {
    copy.disabled = download.disabled = false;
  }
}

copy.onclick = () => exportTable(true);
download.onclick = () => exportTable(false);
