const $ = (selector) => document.querySelector(selector);

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
    ...options,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `${response.status} ${response.statusText}`);
  }
  return response.status === 204 ? null : response.json();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);
}

async function loadIdentity() {
  try {
    const info = await api('/api/version');
    $('#identity').innerHTML = [
      `<span class="pill">v${escapeHtml(info.version)}</span>`,
      `<span class="pill">${escapeHtml(info.env)}</span>`,
      `<span class="pill">sha ${escapeHtml(info.gitSha)}</span>`,
      `<span class="pill">${escapeHtml(info.node)}</span>`,
    ].join(' ');
  } catch (err) {
    $('#identity').textContent = `api unreachable: ${err.message}`;
  }
}

async function loadItems() {
  const list = $('#items');
  try {
    const { items } = await api('/api/items');
    if (items.length === 0) {
      list.innerHTML = '<li class="empty">no items yet</li>';
      return;
    }
    list.innerHTML = items
      .map(
        (item) => `
          <li>
            <span>${escapeHtml(item.name)}</span>
            <button type="button" class="ghost" data-delete="${item.id}">delete</button>
          </li>`,
      )
      .join('');
  } catch (err) {
    list.innerHTML = `<li class="empty">error: ${escapeHtml(err.message)}</li>`;
  }
}

async function loadJobs() {
  const list = $('#jobs');
  try {
    const { jobs } = await api('/api/jobs');
    if (jobs.length === 0) {
      list.innerHTML = '<li class="empty">no jobs yet</li>';
      return;
    }
    list.innerHTML = jobs
      .map(
        (job) => `
          <li>
            <span>#${job.id} ${escapeHtml(job.kind)}</span>
            <span class="badge badge-${escapeHtml(job.status)}">${escapeHtml(job.status)}</span>
          </li>`,
      )
      .join('');
  } catch (err) {
    list.innerHTML = `<li class="empty">error: ${escapeHtml(err.message)}</li>`;
  }
}

$('#item-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('#item-name');
  const name = input.value.trim();
  if (!name) return;
  try {
    await api('/api/items', { method: 'POST', body: JSON.stringify({ name }) });
    input.value = '';
    await loadItems();
  } catch (err) {
    alert(err.message);
  }
});

$('#items').addEventListener('click', async (event) => {
  const id = event.target.dataset?.delete;
  if (!id) return;
  try {
    await api(`/api/items/${id}`, { method: 'DELETE' });
    await loadItems();
  } catch (err) {
    alert(err.message);
  }
});

$('#run-job').addEventListener('click', async () => {
  try {
    await api('/api/jobs', { method: 'POST', body: JSON.stringify({}) });
    await loadJobs();
  } catch (err) {
    alert(err.message);
  }
});

await loadIdentity();
await loadItems();
await loadJobs();
setInterval(loadJobs, 3000);
