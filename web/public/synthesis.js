// The terminal view places this reader inside the displayed tmux synthesis pane.
// Its idle, working and completed states also serve the Live replies view.
const trioSynthesis = (() => {
  const panel = document.getElementById('synthesis');
  const body = document.getElementById('synthesis-reply');
  const question = document.getElementById('synthesis-question');
  const status = document.getElementById('synthesis-status');
  const expand = document.getElementById('synthesis-expand');
  const raw = document.getElementById('synthesis-raw');
  const reader = document.getElementById('synthesis-reader');
  const host = document.getElementById('terminal');
  const compose = document.getElementById('compose');
  const scroll = panel.querySelector('.synthesis-scroll');
  const markdown = window.markdownit({html:false, linkify:false}).disable('image');
  markdown.validateLink = url => /^https?:\/\//i.test(url);
  markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
    tokens[index].attrSet('target', '_blank');
    tokens[index].attrSet('rel', 'noopener noreferrer');
    return renderer.renderToken(tokens, index, options);
  };

  let pane = null, turnId = null, lastBody = '', bounds = '', rowHeight = 0;
  let fitFrame = 0;

  function scheduleFit() {
    if (!fitFrame) fitFrame = requestAnimationFrame(fitText);
  }
  function fitText() {
    fitFrame = 0;
    if (!lastBody || panel.parentElement !== host || !scroll.clientHeight || !scroll.clientWidth) return;
    // Choose the largest readable size that fits the actual Markdown layout.
    // Measure the scrollport, including its prompt, lists, tables and padding.
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    let low = Math.ceil(rem * .75 * 4), high = Math.round(rem * 4);
    const set = quarters => body.style.setProperty('--synthesis-font', quarters / 4 + 'px');
    const fits = () => scroll.scrollHeight <= scroll.clientHeight && scroll.scrollWidth <= scroll.clientWidth;
    set(high);
    if (fits()) return;
    set(low);
    if (!fits()) return;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      set(mid);
      if (fits()) low = mid;
      else high = mid;
    }
    set(low);
  }
  new ResizeObserver(scheduleFit).observe(scroll);
  document.fonts?.addEventListener('loadingdone', scheduleFit);
  function fillReader() {
    reader.querySelector('.synthesis-question').textContent = question.textContent;
    reader.querySelector('.synthesis-prose').replaceChildren(...Array.from(body.childNodes, n => n.cloneNode(true)));
  }
  expand.onclick = () => {
    fillReader();
    reader.showModal();
    reader.querySelector('.synthesis-scroll').scrollTop = 0;
  };
  document.getElementById('synthesis-close').onclick = () => reader.close();
  reader.onclose = () => reader.querySelector('.synthesis-prose').replaceChildren();
  raw.onclick = () => {
    const native = panel.toggleAttribute('data-native');
    raw.textContent = native ? 'Formatted view' : 'Terminal text';
    if (native) host.querySelector('textarea')?.focus({preventScroll:true});
    else scheduleFit();
  };

  function render(turn) {
    const text = turn?.body || '';
    if (text !== lastBody) {
      // Only parser-generated HTML reaches the page. HTML input and images are disabled.
      body.innerHTML = markdown.render(text);
      lastBody = text;
      scheduleFit();
    }
    if (turnId !== turn?.id) {
      scroll.scrollTop = 0;
      if (reader.open) reader.close();
    }
    turnId = turn?.id;
    if (question.textContent !== (turn?.prompt || '')) {
      question.textContent = turn?.prompt || '';
      scheduleFit();
    }
    expand.hidden = !text;
    if (reader.open) fillReader();
    let label = 'Waiting for a shared prompt';
    if (turn) {
      const targets = turn.targets || [];
      const received = turn.received || [];
      const names = {claude:'Claude', codex:'Codex', agy:'Antigravity'};
      const pending = targets.filter(name => !received.includes(name)).map(name => names[name] || name);
      const agents = targets.length === 1 ? 'agent' : 'agents';
      label = turn.state === 'complete' ? targets.length + ' ' + agents
        : turn.state === 'running' ? 'Writing synthesis…'
        : turn.state === 'error' ? (turn.error || 'Synthesis unavailable')
        : received.length + ' of ' + targets.length + ' replies received' + (pending.length ? ' · Waiting for ' + pending.join(', ') : '');
    }
    status.textContent = label;
    panel.dataset.state = turn?.state || 'idle';
  }

  // The position from the VM refers to tmux cells. Verify both pane dividers
  // against this client's rendered screen so zoom, pan or a resize can't put
  // HTML over another terminal. Grid cell sizes include font and device scaling.
  const topBorder = /^[─━┌┬┴┼┐]+ Synthesis [─━┌┬┴┼┐ ]*$/u;
  const bottomBorder = /^[─━┌┬┴┼┐]+ Shared prompt [─━┌┬┴┼┐ ]*$/u;
  function place(term) {
    if (panel.parentElement !== host) return;
    const screen = term && host.querySelector('.xterm-screen');
    const buf = term?.buffer.active;
    if (!pane || !screen || buf?.type !== 'alternate') { panel.hidden = true; return; }
    const dividerWidth = (y, pattern) => {
      if (y < 0 || y >= term.rows) return 0;
      const line = buf.getLine(buf.viewportY + y)?.translateToString(true, 0, term.cols) || '';
      if (line.length === term.cols && pattern.test(line)) return term.cols;
      const clipped = line.slice(0, pane.width).trimEnd();
      return clipped.length === pane.width && pattern.test(clipped) ? pane.width : 0;
    };
    // PTY redraws arrive during a divider drag, before the next room snapshot.
    // Prefer the two borders on screen; the snapshot supplies starting hints.
    let top = pane.top - 1, bottom = top + pane.height + 1;
    let cols = dividerWidth(top, topBorder);
    if (!cols) {
      for (top = 0; top < term.rows; top++) {
        cols = dividerWidth(top, topBorder);
        if (cols) break;
      }
    }
    if (!cols) { panel.hidden = true; return; }
    if (bottom <= top || dividerWidth(bottom, bottomBorder) !== cols) {
      for (bottom = top + 1; bottom < term.rows; bottom++) {
        if (dividerWidth(bottom, bottomBorder) === cols) break;
      }
    }
    if (bottom >= term.rows) { panel.hidden = true; return; }
    const rect = screen.getBoundingClientRect(), origin = host.getBoundingClientRect();
    const cellHeight = rect.height / term.rows;
    rowHeight = cellHeight;
    const box = [rect.left - origin.left, rect.top - origin.top + top * cellHeight,
      rect.width * cols / term.cols, (bottom - top) * cellHeight];
    if (bounds !== box.join(',')) {
      ['left','top','width','height'].forEach((name, i) => { panel.style[name] = box[i] + 'px'; });
      bounds = box.join(',');
      scheduleFit();
    }
    panel.hidden = false;
  }

  function onDivider(y) {
    if (!pane || panel.hidden || panel.parentElement !== host) return false;
    const box = panel.getBoundingClientRect();
    return (y >= box.top && y < box.top + rowHeight) || (y >= box.bottom && y < box.bottom + rowHeight);
  }
  host.addEventListener('pointermove', event => {
    host.toggleAttribute('data-divider', !!event.target.closest('.xterm') && onDivider(event.clientY));
  });
  host.addEventListener('pointerleave', () => host.removeAttribute('data-divider'));

  // tmux handles mouse drags itself. Send a one-finger divider drag through
  // xterm's same mouse handler, leaving touches in either pane to that pane.
  let touchDrag = null;
  function reportMouse(screen, type, point) {
    screen.dispatchEvent(new MouseEvent(type, {bubbles:true, cancelable:true, button:0,
      buttons:type === 'mouseup' ? 0 : 1, clientX:point.clientX, clientY:point.clientY}));
  }
  function endTouch() {
    if (touchDrag?.moving) reportMouse(touchDrag.screen, 'mouseup', touchDrag.last);
    touchDrag = null;
  }
  host.addEventListener('touchstart', event => {
    endTouch();
    if (event.touches.length !== 1 || !event.target.closest('.xterm')) return;
    const start = event.touches[0];
    if (onDivider(start.clientY)) touchDrag = {screen:host.querySelector('.xterm-screen'), start, last:start, moving:false};
  }, {passive:true});
  host.addEventListener('touchmove', event => {
    if (!touchDrag || event.touches.length !== 1) return;
    const point = event.touches[0];
    if (!touchDrag.moving && Math.abs(point.clientY - touchDrag.start.clientY) < 4) return;
    event.preventDefault();
    if (!touchDrag.moving) reportMouse(touchDrag.screen, 'mousedown', touchDrag.start);
    touchDrag.moving = true;
    touchDrag.last = point;
    reportMouse(touchDrag.screen, 'mousemove', point);
  }, {passive:false});
  host.addEventListener('touchend', endTouch);
  host.addEventListener('touchcancel', endTouch);

  function inTerminal(term, geometry, turn) {
    pane = geometry;
    if (panel.parentElement !== host) host.append(panel);
    render(turn);
    place(term);
  }
  function inReplies(turn) {
    if (panel.parentElement !== compose.parentElement) compose.before(panel);
    pane = null;
    bounds = '';
    body.style.removeProperty('--synthesis-font');
    panel.removeAttribute('style');
    panel.removeAttribute('data-native');
    raw.textContent = 'Terminal text';
    panel.hidden = !turn;
    render(turn);
  }
  function reset() {
    endTouch();
    host.removeAttribute('data-divider');
    if (reader.open) reader.close();
    reader.querySelector('.synthesis-question').textContent = '';
    inReplies(null);
  }
  return {inTerminal, inReplies, place, reset};
})();
