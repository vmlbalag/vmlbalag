const PREFIX_MAP = {
  studio: 'WE-3S',
  darkmagic: 'WE-DM',
  frames: 'WE-FR',
};

const BLOB_API = 'https://blob.vercel-storage.com';
const API_VERSION = '10';
const MAX_ATTEMPTS = 25;

async function listExistingMaxNumber(token, prefix) {
  let cursor = undefined;
  let maxNum = 0;
  const matcher = new RegExp(`we-art-house-enquiries/${prefix}-(\\d+)\\.json$`);

  for (let page = 0; page < 20; page++) {
    const qs = new URLSearchParams({
      prefix: `we-art-house-enquiries/${prefix}-`,
      limit: '1000',
    });
    if (cursor) qs.set('cursor', cursor);

    const res = await fetch(`${BLOB_API}?${qs.toString()}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'x-api-version': API_VERSION,
        'cache-control': 'no-store',
      },
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Blob list failed (${res.status}): ${txt}`);
    }

    const data = await res.json();
    const blobs = Array.isArray(data.blobs) ? data.blobs : [];
    for (const blob of blobs) {
      const m = String(blob.pathname || '').match(matcher);
      if (m) {
        const n = parseInt(m[1], 10);
        if (Number.isFinite(n) && n > maxNum) maxNum = n;
      }
    }

    if (!data.hasMore || !data.cursor) break;
    cursor = data.cursor;
  }

  return maxNum;
}

async function claimEnquiryId(token, division, id) {
  const pathname = `we-art-house-enquiries/${id}.json`;
  const payload = JSON.stringify({
    id,
    division,
    createdAt: new Date().toISOString(),
  });

  const res = await fetch(`${BLOB_API}/?pathname=${encodeURIComponent(pathname)}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'x-api-version': API_VERSION,
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '0',
      'x-vercel-blob-cache-control-max-age': '0',
    },
    body: payload,
  });

  if (res.ok) {
    return { claimed: true };
  }

  const errText = await res.text().catch(() => '');
  const lower = errText.toLowerCase();
  if (
    res.status === 409 ||
    res.status === 412 ||
    lower.includes('already exists') ||
    lower.includes('allowoverwrite') ||
    lower.includes('conflict')
  ) {
    return { claimed: false, conflict: true, detail: errText };
  }

  throw new Error(`Blob put failed (${res.status}): ${errText}`);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }

  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    res.status(500).json({ ok: false, error: 'Enquiry ID storage is not configured' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      res.status(400).json({ ok: false, error: 'Invalid JSON body' });
      return;
    }
  }

  const division = String(body?.division || '').trim().toLowerCase();
  const prefix = PREFIX_MAP[division];
  if (!prefix) {
    res.status(400).json({ ok: false, error: 'Invalid division' });
    return;
  }

  try {
    const startMax = await listExistingMaxNumber(token, prefix);
    let candidate = startMax + 1;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const id = `${prefix}-${String(candidate).padStart(4, '0')}`;
      const result = await claimEnquiryId(token, division, id);
      if (result.claimed) {
        res.status(200).json({ ok: true, id, division, persisted: true });
        return;
      }
      candidate += 1;
    }

    res.status(503).json({ ok: false, error: 'Could not allocate unique enquiry ID, please retry' });
  } catch (err) {
    console.error('enquiry-id error:', err);
    res.status(500).json({ ok: false, error: 'Unable to generate enquiry ID right now' });
  }
}
