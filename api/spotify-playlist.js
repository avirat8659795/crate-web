const crypto = require('crypto');

const MAX_TRACKS = 300;
const MAX_PAGES = 10;
const MAX_INPUT_LENGTH = 2048;

let cachedToken = null;
let cachedCredentialKey = null;
let cachedTokenExpiresAt = 0;

function sendJson(res, status, body) {
  res.status(status);
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

function openSpotifyPlaylistId(url) {
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'playlist' || parts.length !== 2) {
    return null;
  }
  return /^[A-Za-z0-9]{22}$/.test(parts[1]) ? parts[1] : null;
}

async function parsePlaylistId(input) {
  if (typeof input !== 'string' || input.trim().length === 0 || input.length > MAX_INPUT_LENGTH) {
    return null;
  }

  let url;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }

  if (url.protocol !== 'https:') {
    return null;
  }

  const host = url.hostname.toLowerCase();
  if (host === 'open.spotify.com') {
    return openSpotifyPlaylistId(url);
  }

  if (host === 'spotify.link' && url.port === '') {
    try {
      const response = await fetch(url.toString(), {
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      const location = response.headers.get('location');
      if (!location) {
        return null;
      }
      const resolved = new URL(location, url);
      if (resolved.protocol !== 'https:' || resolved.hostname.toLowerCase() !== 'open.spotify.com') {
        return null;
      }
      return openSpotifyPlaylistId(resolved);
    } catch {
      return null;
    }
  }

  return null;
}

async function getSpotifyToken(clientId, clientSecret) {
  const credentialKey = crypto
    .createHash('sha256')
    .update(`${clientId}:${clientSecret}`)
    .digest('hex');
  const now = Date.now();
  if (
    cachedToken &&
    cachedCredentialKey === credentialKey &&
    cachedTokenExpiresAt > now + 30000
  ) {
    return cachedToken;
  }

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const response = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      authorization: `Basic ${credentials}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    throw new Error('Spotify token request failed.');
  }

  const payload = await response.json();
  if (!payload.access_token) {
    throw new Error('Spotify token request failed.');
  }

  cachedToken = payload.access_token;
  cachedCredentialKey = credentialKey;
  cachedTokenExpiresAt = now + (Number(payload.expires_in) || 3600) * 1000;
  return cachedToken;
}

function mapTrack(item) {
  const track = item && item.track;
  if (!track || !track.id) {
    return null;
  }
  const images = (track.album && track.album.images) || [];
  const artists = (track.artists || []).map((artist) => artist.name).filter(Boolean);
  return {
    id: track.id,
    title: track.name || 'Untitled track',
    artist: artists.join(', ') || 'Unknown artist',
    album: (track.album && track.album.name) || 'Unknown album',
    durationMs: track.duration_ms || 0,
    explicit: track.explicit === true,
    artworkUrl: images[0] ? images[0].url : null,
  };
}

function isSpotifyApiUrl(endpoint) {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && url.hostname.toLowerCase() === 'api.spotify.com';
  } catch {
    return false;
  }
}

async function fetchPlaylist(playlistId, token) {
  const fields = [
    'id',
    'name',
    'description',
    'images',
    'tracks(items(track(id,name,artists(name),album(name,images),duration_ms,explicit)),next,limit,offset,total)',
  ].join(',');
  let endpoint = `https://api.spotify.com/v1/playlists/${playlistId}?fields=${encodeURIComponent(fields)}&limit=100`;
  let playlist = null;
  const tracks = [];
  let pages = 0;

  while (endpoint && tracks.length < MAX_TRACKS && pages < MAX_PAGES) {
    if (!isSpotifyApiUrl(endpoint)) {
      throw new Error('Spotify playlist request failed.');
    }
    const response = await fetch(endpoint, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      throw new Error('Spotify playlist request failed.');
    }
    const payload = await response.json();
    playlist = playlist || payload;
    pages++;
    for (const item of (payload.tracks && payload.tracks.items) || []) {
      if (tracks.length >= MAX_TRACKS) {
        break;
      }
      const track = mapTrack(item);
      if (track) {
        tracks.push(track);
      }
    }
    endpoint = payload.tracks && payload.tracks.next;
  }

  if (!playlist) {
    throw new Error('Spotify playlist request failed.');
  }

  const images = playlist.images || [];
  return {
    id: playlist.id || playlistId,
    title: playlist.name || 'Playlist',
    description: playlist.description || '',
    artworkUrl: images[0] ? images[0].url : null,
    tracks,
  };
}

async function handler(req, res) {
  if (req.method !== 'GET') {
    sendJson(res, 405, {
      code: 'METHOD_NOT_ALLOWED',
      message: 'Use GET for Spotify playlist lookup.',
    });
    return;
  }

  const input = new URL(req.url, 'http://localhost').searchParams.get('url');
  let playlistId = null;
  try {
    playlistId = await parsePlaylistId(input);
  } catch {
    playlistId = null;
  }
  if (!playlistId) {
    sendJson(res, 400, {
      code: 'INVALID_PLAYLIST_LINK',
      message: 'Paste a valid public Spotify playlist link.',
    });
    return;
  }

  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    sendJson(res, 503, {
      code: 'SPOTIFY_NOT_CONFIGURED',
      message: 'Add SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET to Vercel.',
    });
    return;
  }

  try {
    const token = await getSpotifyToken(clientId, clientSecret);
    const playlist = await fetchPlaylist(playlistId, token);
    sendJson(res, 200, playlist);
  } catch (error) {
    const tokenFailed = error && error.message === 'Spotify token request failed.';
    sendJson(res, 502, {
      code: tokenFailed ? 'SPOTIFY_TOKEN_FAILED' : 'SPOTIFY_UPSTREAM_ERROR',
      message: tokenFailed ? 'Spotify token request failed.' : 'Unable to load this playlist. Try again.',
    });
  }
}

module.exports = handler;
