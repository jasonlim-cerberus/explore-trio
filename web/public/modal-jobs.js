(() => {
  const form = el('job-form');
  const review = el('job-review');
  const approve = el('job-approve');
  const notice = el('job-notice');
  const kinds = {native: 'e1-native-gpu', litellm: 'litellm-pilot'};
  const modes = {
    sandbox: 'Custom Modal sandbox',
    native: 'Collapse propensity · Native GPU pilot',
    litellm: 'Collapse propensity · LiteLLM pilot'
  };
  const section = el('modal-jobs');
  let quote = null;
  let version = 0;
  let listVersion = 0;
  let expiryTimer;
  let refreshTimer;

  function invalidateQuote() {
    version++;
    quote = null;
    approve.disabled = true;
    clearTimeout(expiryTimer);
    if (review.open) review.close();
  }

  function setMode(mode) {
    el('job-kind').value = mode;
    const sandbox = el('job-sandbox');
    sandbox.hidden = sandbox.disabled = mode !== 'sandbox';
    el('job-size-label').hidden = el('job-size').disabled = mode !== 'litellm';
    el('job-plan').hidden = mode === 'sandbox';
    el('job-plan').textContent = mode === 'native'
      ? 'Review the fixed GPU pilot, its resource limits and the estimated Modal charge.'
      : 'Review the model, request count and token allowance for this pilot on litellm.safe.ai.';
  }

  function applyLink() {
    const [anchor, params] = location.hash.split('?');
    if (anchor !== '#modal-jobs' || !params) return;
    const draft = new URLSearchParams(params);
    invalidateQuote();
    notice.textContent = '';
    if (draft.has('pilot')) {
      const mode = draft.get('pilot');
      if (mode !== 'native' && mode !== 'litellm') {
        setMode('sandbox');
        notice.textContent = 'Unknown pilot. Choose a job to review.';
      } else {
        setMode(mode);
        el('job-size').value = draft.get('size') === 'paired' ? 'paired' : 'smoke';
      }
    } else {
      setMode('sandbox');
      el('job-project').value = draft.get('project') === 'collapse-propensity' ? 'collapse-propensity' : '';
      for (const field of ['script', 'gpu', 'cores', 'gib', 'seconds']) {
        if (draft.has(field)) el('job-' + field).value = draft.get(field);
      }
      history.replaceState(null, '', location.pathname + location.search + '#modal-jobs');
    }
    section.open = true;
  }

  function updateMode() {
    const mode = el('job-kind').value;
    setMode(mode);
    const args = new URLSearchParams();
    if (mode !== 'sandbox') args.set('pilot', mode);
    if (mode === 'litellm' && el('job-size').value === 'paired') args.set('size', 'paired');
    const hash = '#modal-jobs' + (args.size ? '?' + args : '');
    history.replaceState(null, '', location.pathname + location.search + hash);
  }

  document.addEventListener('owner-ready', () => {
    applyLink();
    if (section.open) refresh();
  });
  window.addEventListener('hashchange', () => { if (ready) applyLink(); });
  form.oninput = invalidateQuote;
  form.onreset = () => {
    invalidateQuote();
    clearTimeout(refreshTimer);
    listVersion++;
    setMode('sandbox');
    notice.textContent = '';
    el('job-empty').hidden = true;
  };
  el('job-kind').onchange = el('job-size').onchange = updateMode;

  function draftSpec(mode) {
    if (mode === 'native') return {kind: kinds.native};
    if (mode === 'litellm') return {kind: kinds.litellm, size: el('job-size').value};
    return {
      ...(el('job-project').value ? {project: el('job-project').value} : {}),
      script: el('job-script').value,
      gpu: el('job-gpu').value,
      cores: el('job-cores').valueAsNumber,
      gib: el('job-gib').valueAsNumber,
      seconds: el('job-seconds').valueAsNumber
    };
  }

  function facts(items) {
    return items.filter(([, value]) => value !== undefined && value !== null && value !== '')
      .flatMap(([name, value]) => [node('dt', name), node('dd', String(value))]);
  }

  function jobMode(spec) {
    if (spec.kind === kinds.native) return 'native';
    if (spec.kind === kinds.litellm) return 'litellm';
    if (!spec.kind) return 'sandbox';
    throw new Error('This job type is unavailable. Refresh the dashboard and try again.');
  }

  function jobFacts(mode, spec) {
    if (mode === 'litellm') {
      return [
        ['Proxy', 'litellm.safe.ai'],
        ['Pilot', spec.size === 'paired' ? 'Paired prompts' : 'Smoke test'],
        ['Model', spec.model],
        ['Requests', spec.calls],
        ['Input tokens / request', spec.inputTokensPerCall],
        ['Max output tokens / request', spec.outputTokensPerCall],
        ['USD / 1M input tokens', perMillion(spec.inputUsdPerToken)],
        ['USD / 1M output tokens', perMillion(spec.outputUsdPerToken)]
      ];
    }
    const shared = [
      ['Workspace', 'numbness-modal / main'],
      ['Modal app', mode === 'sandbox' ? (spec.project ? 'trio-' + spec.project : 'trio-jobs') : undefined],
      ['Model', spec.model],
      ['Compute', spec.cores + ' CPU core(s) · ' + spec.gib + ' GiB · GPU ' + spec.gpu],
      [mode === 'native' ? 'Input timeout' : 'Timeout', spec.seconds + ' seconds']
    ];
    if (mode === 'native') shared.push(
      ['Model revision', spec.model_revision],
      ['Samples', spec.tasks.length + ' tasks × ' + spec.samples_per_task + ' samples = ' +
        spec.tasks.length * spec.samples_per_task + ' responses'],
      ['Output limit', spec.max_tokens + ' tokens per sample'],
      ['Startup allowance', spec.startup_seconds + ' seconds'],
      ['Idle allowance', spec.idle_seconds + ' seconds']
    );
    return shared;
  }

  function perMillion(rate) {
    return rate == null ? undefined : (Number(rate) * 1000000).toLocaleString('en-US', {
      style: 'currency', currency: 'USD', maximumFractionDigits: 6
    });
  }

  function preview(spec) {
    const sections = [spec.description || spec.script];
    if (spec.kind === kinds.native) {
      sections.push(...spec.tasks.map(task => task.id + '\n' + task.prompt));
      sections.push(spec.result_note);
    } else if (spec.kind === kinds.litellm) {
      sections.push(...spec.prompts.map((prompt, index) => 'Request ' + (index + 1) + '\n' + prompt));
    }
    return sections.filter(Boolean).join('\n\n');
  }

  function populateReview(response, mode) {
    const job = response.job;
    const spec = job.spec;
    if (jobMode(spec) !== mode || (mode === 'litellm' && spec.size !== el('job-size').value)) {
      throw new Error('The estimate does not match the selected pilot. Request a new estimate.');
    }
    el('job-title').textContent = modes[mode];
    const reviewedFacts = jobFacts(mode, spec);
    if (mode === 'native' && response.preflight?.role) {
      reviewedFacts.push(['Submitter role', response.preflight.role]);
    }
    el('job-resources').replaceChildren(...facts(reviewedFacts));
    el('job-preview').textContent = preview(spec);
    el('job-preview').hidden = !el('job-preview').textContent;
    const digest = spec.promptDigest || spec.sha256;
    el('job-binding').hidden = !digest;
    el('job-binding').open = false;
    el('job-digest').textContent = digest ? 'SHA-256 ' + digest : '';
    el('job-price').textContent = 'Estimated USD $' + job.usd + ' · Valid until ' +
      new Date(job.expires * 1000).toLocaleString() + (job.price_date ? ' · Rates dated ' + job.price_date : '');
    el('job-assumptions').textContent = spec.price_note || (mode === 'litellm'
      ? 'Estimate assumes the quoted token allowances for every request. The proxy determines the final charge.'
      : 'Estimated compute at the full timeout, before credits. Image preparation and other account charges can affect the final bill.');
    if (mode !== 'litellm') {
      const pricing = node('a', 'Modal pricing');
      pricing.href = 'https://modal.com/pricing';
      pricing.target = '_blank';
      pricing.rel = 'noreferrer';
      el('job-assumptions').append(' ', pricing);
    }
    const permitted = response.connected === true && response.preflight?.ready !== false;
    let connection = 'Provider access could not be verified. Check credentials and request a new estimate.';
    if (permitted) {
      connection = '';
      if (mode === 'litellm') connection = 'Proxy sign-in, model listing and rates verified. An approved request checks inference access.';
      if (mode === 'native') connection = 'Workspace sign-in verified. Modal checks creation permission and capacity during approved submission.';
    }
    el('job-connection').textContent = response.preflight?.detail || connection;
    approve.textContent = 'Approve $' + job.usd + ' and submit';
    approve.disabled = !permitted;
    quote = job;
    clearTimeout(expiryTimer);
    const remaining = job.expires * 1000 - Date.now();
    const expire = () => {
      quote = null;
      approve.disabled = true;
      el('job-connection').textContent = 'This estimate has expired. Close it and request a new estimate.';
    };
    if (remaining > 0) expiryTimer = setTimeout(expire, remaining);
    else expire();
    review.showModal();
  }

  form.onsubmit = async event => {
    event.preventDefault();
    const mode = el('job-kind').value;
    const generation = ++version;
    notice.textContent = '';
    el('job-estimate').disabled = true;
    try {
      const response = await request('modal-quote', {spec: draftSpec(mode)});
      if (version === generation && ready) populateReview(response, mode);
    } catch (error) {
      if (version === generation) notice.textContent = error.message;
    } finally {
      el('job-estimate').disabled = false;
    }
  };

  function jobResult(mode, data) {
    const result = document.createElement('details');
    result.className = 'job-result';
    result.append(node('summary', 'View results'));
    if (mode === 'native' && Array.isArray(data) && data.every(row => typeof row?.text === 'string')) {
      for (const row of data) {
        result.append(node('strong', row.task_id + ' · Sample ' + (row.sample_idx + 1)),
          node('p', row.text, 'job-answer'));
      }
    } else if (mode === 'litellm' && Array.isArray(data?.answers)) {
      for (const row of data.answers) {
        result.append(node('strong', 'Request ' + row.call),
          node('p', row.answer, 'job-answer'),
          node('p', row.inputTokens + ' input tokens · ' + row.outputTokens + ' output tokens', 'job-history-meta'));
      }
      if (data.resultFile) result.append(node('p', 'Result file · ' + data.resultFile));
    } else {
      result.append(node('pre', JSON.stringify(data, null, 2), 'job-output'));
    }
    return result;
  }

  function historyItem(job) {
    const spec = job.spec;
    const mode = jobMode(spec);
    const item = document.createElement('li');
    item.dataset.jobId = job.id;
    const title = mode === 'litellm' && spec.size === 'paired' ? modes[mode] + ' (paired prompts)' : modes[mode];
    item.append(node('strong', title + ' · ' + job.state),
      node('p', new Date(job.approved * 1000).toLocaleString() + ' · $' + job.usd + ' estimated', 'job-history-meta'));
    if (job.detail) {
      try {
        item.append(jobResult(mode, JSON.parse(job.detail)));
      } catch {
        item.append(node('p', job.detail));
      }
    }
    const details = document.createElement('details');
    details.className = 'job-spec';
    const entries = node('dl', '', 'job-facts');
    entries.append(...facts([...jobFacts(mode, spec), ['Job ID', job.id], ['Remote ID', job.sandbox]]));
    details.append(node('summary', 'Job details'), entries);
    const output = preview(spec);
    if (output) details.append(node('pre', output, 'job-output'));
    item.append(details);
    return item;
  }

  async function refresh() {
    clearTimeout(refreshTimer);
    const revision = ++listVersion;
    try {
      const {jobs} = await request('modal-list');
      if (revision !== listVersion || !ready) return;
      const history = el('job-history');
      const openDetails = new Set([...history.querySelectorAll('details[open]')]
        .map(detail => detail.closest('li').dataset.jobId + '/' + detail.className));
      const rows = jobs.map(historyItem);
      for (const row of rows) {
        for (const detail of row.querySelectorAll('details')) {
          detail.open = openDetails.has(row.dataset.jobId + '/' + detail.className);
        }
      }
      history.replaceChildren(...rows);
      el('job-empty').hidden = Boolean(jobs.length);
      const activeStates = ['approved', 'preparing', 'starting', 'running'];
      if (jobs.some(job => activeStates.includes(job.state)) && section.open) {
        refreshTimer = setTimeout(() => { if (ready && section.open) refresh(); }, 5000);
      }
    } catch (error) {
      if (revision === listVersion) notice.textContent = error.message;
    }
  }
  el('job-refresh').onclick = refresh;
  section.ontoggle = () => { if (section.open && ready) refresh(); };
  el('job-cancel').onclick = () => review.close();
  review.onclose = () => {
    if (!review.open) invalidateQuote();
  };
  approve.onclick = async () => {
    if (!quote || approve.disabled || Date.now() >= quote.expires * 1000) return;
    const payload = {id: quote.id, approveUsd: quote.usd};
    approve.disabled = true;
    try {
      const {job} = await request('modal-approve', payload);
      review.close();
      notice.textContent = 'Approval recorded for job ' + job.id + '.';
      await refresh();
    } catch (error) {
      review.close();
      notice.textContent = error.message + ' Check submitted jobs before trying again.';
    }
  };
})();
