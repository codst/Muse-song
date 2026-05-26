/* ==========================================
   MUSE AUDIO PLAYER — MAIN JAVASCRIPT
   ========================================== */

// Singleton Audio Element
const audio = new Audio();

// Global State Object
const state = {
  tracks: [],          // Track objects { id, file, title, artist, album, artwork, thumbUrl, added }
  displayOrder: [],    // sorted indices into tracks[]
  queue: [],           // playback queue indices into tracks[]
  idx: -1,             // current position in queue
  playing: false,
  mode: localStorage.getItem('muse-mode') || 'none', // 'none'|'all'|'one'|'shuffle'
  muted: false,
  search: '',
  sort: 'added',       // 'added'|'title'|'artist'
  loading: true,       // true until DB init finishes
  view: 'lib',         // 'lib'|'player'
  pendingImport: null, // array of { id, file, title, artist, album, artwork }
  dragCounter: 0,      // for counter-based drag overlays
  currentBlobUrl: null
};

// ==========================================
// 1. TEXT DECODER & FILE HELPERS (Pure JS ID3)
// ==========================================

function decodeText(bytes, encodingByte) {
  let label = 'utf-8';
  if (encodingByte === 0) label = 'iso-8859-1';
  else if (encodingByte === 1) label = 'utf-16';
  else if (encodingByte === 2) label = 'utf-16be';
  else if (encodingByte === 3) label = 'utf-8';

  try {
    const decoder = new TextDecoder(label);
    const text = decoder.decode(bytes);
    return text.replace(/\0+$/, '').replace(/^\0+/, '').trim();
  } catch (err) {
    return '';
  }
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// Manually parse ID3 tags from ArrayBuffer with dynamic size slicing
async function parseID3Tags(file) {
  try {
    // 1. Read first 10 bytes to verify ID3 and determine total tag size
    const headerSlice = file.slice(0, 10);
    const headerBuffer = await headerSlice.arrayBuffer();
    const headerData = new Uint8Array(headerBuffer);

    // Verify it starts with 'I','D','3' (0x49, 0x44, 0x33)
    if (headerData[0] !== 0x49 || headerData[1] !== 0x44 || headerData[2] !== 0x33) {
      return {};
    }

    const version = headerData[3]; // v2.3, v2.4, etc.
    const tagSize = ((headerData[6] & 0x7F) << 21) | ((headerData[7] & 0x7F) << 14) | ((headerData[8] & 0x7F) << 7) | (headerData[9] & 0x7F);

    // Slice exactly tagSize + 10 bytes (cap at 8MB max to avoid memory bloating)
    const totalSize = Math.min(file.size, Math.min(tagSize + 10, 8 * 1024 * 1024));
    const fullSlice = file.slice(0, totalSize);
    const arrayBuffer = await fullSlice.arrayBuffer();
    const data = new Uint8Array(arrayBuffer);

    let offset = 10;
    let title = '';
    let artist = '';
    let album = '';
    let artworkDataUrl = null;

    const limit = Math.min(tagSize + 10, data.length);

    while (offset < limit - 10) {
      // Validate frame id (must be UPPERCASE ASCII)
      let isValidId = true;
      for (let i = 0; i < 4; i++) {
        const charCode = data[offset + i];
        if (charCode < 48 || (charCode > 57 && charCode < 65) || charCode > 90) {
          isValidId = false;
          break;
        }
      }
      if (!isValidId) break;

      const frameId = String.fromCharCode(data[offset], data[offset+1], data[offset+2], data[offset+3]);

      let frameSize = 0;
      if (version === 4) {
        frameSize = ((data[offset+4] & 0x7F) << 21) | ((data[offset+5] & 0x7F) << 14) | ((data[offset+6] & 0x7F) << 7) | (data[offset+7] & 0x7F);
      } else {
        frameSize = (data[offset+4] << 24) | (data[offset+5] << 16) | (data[offset+6] << 8) | data[offset+7];
      }

      if (frameSize <= 0 || offset + 10 + frameSize > limit) {
        break;
      }

      const contentOffset = offset + 10;

      if (frameId === "TIT2") {
        title = decodeText(data.subarray(contentOffset + 1, contentOffset + frameSize), data[contentOffset]);
      } else if (frameId === "TPE1") {
        artist = decodeText(data.subarray(contentOffset + 1, contentOffset + frameSize), data[contentOffset]);
      } else if (frameId === "TALB") {
        album = decodeText(data.subarray(contentOffset + 1, contentOffset + frameSize), data[contentOffset]);
      } else if (frameId === "APIC") {
        try {
          const encodingByte = data[contentOffset];
          let p = contentOffset + 1;

          // Find null terminated MIME type string
          let mimeEnd = p;
          while (mimeEnd < contentOffset + frameSize && data[mimeEnd] !== 0) { mimeEnd++; }
          const mimeTypeBytes = data.subarray(p, mimeEnd);
          const mimeType = new TextDecoder('ascii').decode(mimeTypeBytes) || 'image/jpeg';
          p = mimeEnd + 1;

          const picType = data[p];
          p = p + 1;

          // Find null terminated description
          let descEnd = p;
          const isTwoByte = (encodingByte === 1 || encodingByte === 2);
          if (isTwoByte) {
            while (descEnd < contentOffset + frameSize - 1) {
              if (data[descEnd] === 0 && data[descEnd+1] === 0) {
                descEnd += 2;
                break;
              }
              descEnd++;
            }
          } else {
            while (descEnd < contentOffset + frameSize) {
              if (data[descEnd] === 0) {
                descEnd += 1;
                break;
              }
              descEnd++;
            }
          }
          p = descEnd;

          const picData = data.subarray(p, contentOffset + frameSize);
          if (picData.length > 0) {
            const blob = new Blob([picData], { type: mimeType });
            artworkDataUrl = await blobToDataURL(blob);
          }
        } catch (apicError) {
          console.error("APIC frames parse error:", apicError);
        }
      }

      offset += 10 + frameSize;
    }

    return { title, artist, album, artwork: artworkDataUrl };
  } catch (err) {
    console.error("ID3 processing crash:", err);
    return {};
  }
}

// ==========================================
// 2. DETERMINISTIC THEME/ARTWORK GENERATOR
// ==========================================

function generateThumbnail(filename, filesize, title) {
  const canvas = document.createElement('canvas');
  canvas.width = 300;
  canvas.height = 300;
  const ctx = canvas.getContext('2d');

  // FNV-1a Hash of seed
  const seed = filename + filesize;
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }

  // Seeded xorshift PRNG
  let s = h || 1;
  function rand() {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  }

  // Pre-roll
  for (let i = 0; i < 5; i++) rand();

  // Color Palette: Deep luxury darks tailored for "Sophisticated Dark"
  const baseHue = 35 + rand() * 15; // warm amber-gold hues
  const shiftHue = (baseHue + 20 + rand() * 30) % 360; 
  
  // Create beautiful background dark rich gradient
  const grad = ctx.createLinearGradient(0, 0, 300, 300);
  grad.addColorStop(0, '#060606');
  grad.addColorStop(0.5, '#0c0b0a');
  grad.addColorStop(1, '#050404');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 300, 300);

  // Soft gold and bronze light ambient back-glows (radial orbits)
  for (let g = 0; g < 3; g++) {
    const gx = 50 + rand() * 200;
    const gy = 50 + rand() * 200;
    const gr = 80 + rand() * 100;
    const ghue = g % 2 === 0 ? baseHue : shiftHue;
    
    const glowGrad = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr);
    glowGrad.addColorStop(0, `hsla(${ghue}, 65%, 15%, 0.4)`);
    glowGrad.addColorStop(1, `hsla(${ghue}, 65%, 15%, 0)`);
    ctx.fillStyle = glowGrad;
    ctx.beginPath();
    ctx.arc(gx, gy, gr, 0, Math.PI * 2);
    ctx.fill();
  }

  // Elegant luxury background geometry: concentric vinyl master grooves
  ctx.strokeStyle = 'rgba(200, 160, 106, 0.08)'; // luxury gold accent
  ctx.lineWidth = 0.8;
  const numRings = 12 + Math.floor(rand() * 8);
  for (let r = 0; r < numRings; r++) {
    const radius = 35 + (r * 10) + rand() * 3;
    ctx.beginPath();
    ctx.arc(150, 150, radius, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Dynamic Abstract Gold Soundwaves (Sine-Bezier path) in behind the letter
  ctx.strokeStyle = 'rgba(200, 160, 106, 0.22)';
  ctx.lineWidth = 1.0;
  ctx.beginPath();
  let x = 30;
  ctx.moveTo(x, 150);
  while (x < 270) {
    const segmentWidth = 15 + rand() * 15;
    const targetX = Math.min(270, x + segmentWidth);
    const midX = (x + targetX) / 2;
    const waveAmplitude = (20 + rand() * 40) * (Math.sin((x - 30) / 240 * Math.PI)); // peaks in middle
    const targetY = 150 + (rand() > 0.5 ? 1 : -1) * waveAmplitude;
    ctx.quadraticCurveTo(midX, targetY, targetX, 150);
    x = targetX;
  }
  ctx.stroke();

  // Core High-Contrast Elegantly Typography Monogram
  const char = (title && title.trim()) ? title.trim().charAt(0).toUpperCase() : 'M';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.95)';
  ctx.shadowBlur = 12;
  ctx.shadowOffsetX = 2;
  ctx.shadowOffsetY = 4;

  // Render luxurious letter inside
  ctx.font = '800 84px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Georgia, serif';
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  
  // Fill text and reset shadow
  ctx.fillText(char, 150, 150);
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;

  // Add subtle gold overlay on the text for metallic depth
  const textGrad = ctx.createLinearGradient(0, 100, 0, 200);
  textGrad.addColorStop(0, 'rgba(255, 255, 255, 0.4)');
  textGrad.addColorStop(0.5, 'rgba(200, 160, 106, 0.65)'); // gold core blend
  textGrad.addColorStop(1, 'rgba(13, 10, 8, 0.3)');
  ctx.fillStyle = textGrad;
  ctx.globalCompositeOperation = 'source-atop';
  ctx.fillText(char, 150, 150);
  ctx.globalCompositeOperation = 'source-over';

  // Draw ultra-fine golden inner target ring
  ctx.strokeStyle = 'rgba(200, 160, 106, 0.4)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.arc(150, 150, 68, 0, Math.PI * 2);
  ctx.stroke();

  // Top-left ambient luxury light specular flare
  const specGrad = ctx.createRadialGradient(25, 25, 0, 25, 25, 180);
  specGrad.addColorStop(0, 'rgba(255, 255, 255, 0.12)');
  specGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = specGrad;
  ctx.beginPath();
  ctx.arc(25, 25, 180, 0, Math.PI * 2);
  ctx.fill();

  // High Performance 64x64 micro grain tiled block mapping (highly optimised)
  const grainCanvas = document.createElement('canvas');
  grainCanvas.width = 64;
  grainCanvas.height = 64;
  const grainCtx = grainCanvas.getContext('2d');
  const imgData = grainCtx.createImageData(64, 64);
  const data32 = new Uint32Array(imgData.data.buffer);

  for (let i = 0; i < data32.length; i++) {
    const noise = Math.floor(rand() * 255);
    data32[i] = (noise << 24) | (noise << 16) | (noise << 8) | 0x06; // transparent film grain
  }
  grainCtx.putImageData(imgData, 0, 0);

  const pattern = ctx.createPattern(grainCanvas, 'repeat');
  ctx.fillStyle = pattern;
  ctx.globalAlpha = 0.5;
  ctx.fillRect(0, 0, 300, 300);
  ctx.globalAlpha = 1.0;

  // Clean vignette
  const vigGrad = ctx.createRadialGradient(150, 150, 60, 150, 150, 212);
  vigGrad.addColorStop(0, 'rgba(0,0,0,0)');
  vigGrad.addColorStop(1, 'rgba(0,0,0,0.6)');
  ctx.fillStyle = vigGrad;
  ctx.fillRect(0, 0, 300, 300);

  return canvas.toDataURL('image/webp', 0.90);
}

// ==========================================
// 3. PERSISTENT STORAGE LAYER (IndexedDB)
// ==========================================

const DB_NAME = 'muse-library';
const DB_VERSION = 1;
let db = null;

function initDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (e) => {
      const database = request.result;
      if (!database.objectStoreNames.contains('tracks')) {
        database.createObjectStore('tracks', { keyPath: 'id' });
      }
    };
    request.onsuccess = () => {
      db = request.result;
      resolve(db);
    };
    request.onerror = () => {
      reject(request.error);
    };
  });
}

function dbSave(track) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('tracks', 'readwrite');
    const store = tx.objectStore('tracks');
    const request = store.put(track);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

function dbLoadAll() {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('tracks', 'readonly');
    const store = tx.objectStore('tracks');
    const request = store.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function dbDelete(id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('tracks', 'readwrite');
    const store = tx.objectStore('tracks');
    const request = store.delete(id);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

// ==========================================
// 4. AUDIO ENGINE SETUP (Dynamics Compressor)
// ==========================================

let audioCtx = null;
let sourceNode = null;
let compressorNode = null;
let gainNode = null;

function initAudioContext() {
  if (audioCtx) return;
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    sourceNode = audioCtx.createMediaElementSource(audio);
    compressorNode = audioCtx.createDynamicsCompressor();
    gainNode = audioCtx.createGain();

    // Dynamics Compressor Settings
    compressorNode.threshold.value = -18;
    compressorNode.knee.value = 10;
    compressorNode.ratio.value = 4;
    compressorNode.attack.value = 0.003;  // 3ms
    compressorNode.release.value = 0.250; // 250ms

    gainNode.gain.value = 1.0;

    // Connect nodes
    sourceNode.connect(compressorNode);
    compressorNode.connect(gainNode);
    gainNode.connect(audioCtx.destination);
  } catch (err) {
    console.error("AudioContext initialization error:", err);
  }
}

// Resume/Wake audio context on interacting gestures
function wakeAudioContext() {
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume();
  }
}

// ==========================================
// 5. QUEUE ENGINE & ORDER HANDLERS
// ==========================================

function rebuildOrder(forcedTrackId = null) {
  // Store current song's id to preserve its highlight position in sorted queue
  let currentTrackId = forcedTrackId;
  if (currentTrackId === null && state.idx >= 0 && state.idx < state.queue.length) {
    const activeIdx = state.queue[state.idx];
    if (state.tracks[activeIdx]) {
      currentTrackId = state.tracks[activeIdx].id;
    }
  }

  // 1. Sort state.tracks indices to formulate displayOrder
  const sortedIndices = state.tracks.map((_, i) => i);
  if (state.sort === 'added') {
    // Newer tracks first
    sortedIndices.sort((a, b) => state.tracks[b].added - state.tracks[a].added);
  } else if (state.sort === 'title') {
    sortedIndices.sort((a, b) => {
      const valA = (state.tracks[a].title || '').toLowerCase();
      const valB = (state.tracks[b].title || '').toLowerCase();
      return valA.localeCompare(valB);
    });
  } else if (state.sort === 'artist') {
    sortedIndices.sort((a, b) => {
      const valA = (state.tracks[a].artist || '').toLowerCase();
      const valB = (state.tracks[b].artist || '').toLowerCase();
      return valA.localeCompare(valB);
    });
  }
  state.displayOrder = sortedIndices;

  // 2. Formulate queue listing based on layout mode
  if (state.mode === 'shuffle') {
    // Fisher-Yates array shuffling
    const shuffleList = [...state.displayOrder];
    for (let i = shuffleList.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffleList[i], shuffleList[j]] = [shuffleList[j], shuffleList[i]];
    }
    state.queue = shuffleList;
  } else {
    state.queue = [...state.displayOrder];
  }

  // 3. Find/Repoint index
  if (currentTrackId !== null) {
    const newQueueIdx = state.queue.findIndex(idx => state.tracks[idx].id === currentTrackId);
    if (newQueueIdx !== -1) {
      state.idx = newQueueIdx;
    } else {
      state.idx = -1;
    }
  } else {
    state.idx = -1;
  }
}

// Play item by queue index
function loadAndPlay(queueIndex) {
  if (queueIndex < 0 || queueIndex >= state.queue.length) return;

  wakeAudioContext();
  initAudioContext();

  // Clear previous blob urls to avoid massive leaks
  if (state.currentBlobUrl) {
    URL.revokeObjectURL(state.currentBlobUrl);
    state.currentBlobUrl = null;
  }

  state.idx = queueIndex;
  const trackIdx = state.queue[queueIndex];
  const track = state.tracks[trackIdx];
  if (!track) return;

  const blobUrl = URL.createObjectURL(track.file);
  state.currentBlobUrl = blobUrl;

  audio.src = blobUrl;
  audio.load();
  audio.play()
    .then(() => {
      state.playing = true;
      renderAll();
    })
    .catch(err => {
      console.warn("Playback blocked or interrupted:", err);
      state.playing = false;
      renderAll();
    });

  // Setup OS native lockscreen coordinates
  if ('mediaSession' in navigator) {
    const artSet = [];
    if (track.artwork) {
      artSet.push({ src: track.artwork, sizes: '512x512', type: 'image/jpeg' });
    } else if (track.thumbUrl) {
      artSet.push({ src: track.thumbUrl, sizes: '300x300', type: 'image/webp' });
    }

    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album || '',
      artwork: artSet
    });
  }

  // Crossfade layout artwork
  triggerArtCrossfade(track.artwork || track.thumbUrl);
}

function triggerArtCrossfade(newSrc) {
  const playerArtImg = document.getElementById('player-art');
  if (!playerArtImg) return;

  playerArtImg.style.transition = 'opacity 180ms ease-out';
  playerArtImg.style.opacity = '0';

  setTimeout(() => {
    playerArtImg.src = newSrc;
    playerArtImg.onload = () => {
      playerArtImg.style.opacity = '1';
    };
    // immediate fallback for secure cached loads
    playerArtImg.style.opacity = '1';
  }, 180);
}

function togglePlay() {
  if (state.queue.length === 0) return;
  
  initAudioContext();
  wakeAudioContext();

  if (state.idx === -1) {
    // start from the beginning of the queue
    loadAndPlay(0);
    return;
  }

  if (audio.paused) {
    audio.play()
      .then(() => {
        state.playing = true;
        renderAll();
      })
      .catch(err => {
        console.warn("Play error:", err);
      });
  } else {
    audio.pause();
    state.playing = false;
    renderAll();
  }
}

function nextTrack() {
  if (state.queue.length === 0) return;
  let nextVal = state.idx + 1;
  if (nextVal >= state.queue.length) {
    if (state.mode === 'all' || state.mode === 'shuffle') {
      nextVal = 0;
    } else {
      // stop playback
      audio.pause();
      state.playing = false;
      renderAll();
      return;
    }
  }
  loadAndPlay(nextVal);
}

function prevTrack() {
  if (state.queue.length === 0) return;
  
  if (audio.currentTime > 3) {
    audio.currentTime = 0;
    return;
  }

  let prevVal = state.idx - 1;
  if (prevVal < 0) {
    if (state.mode === 'all' || state.mode === 'shuffle') {
      prevVal = state.queue.length - 1;
    } else {
      audio.currentTime = 0;
      return;
    }
  }
  loadAndPlay(prevVal);
}

// Media Session action setups
function setupMediaSession() {
  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('play', togglePlay);
    navigator.mediaSession.setActionHandler('pause', togglePlay);
    navigator.mediaSession.setActionHandler('previoustrack', prevTrack);
    navigator.mediaSession.setActionHandler('nexttrack', nextTrack);
  }
}

// ==========================================
// 6. GENERAL UTILITIES
// ==========================================

function formatTime(secs) {
  if (isNaN(secs) || secs === Infinity) return '0:00';
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

// ==========================================
// 7. RENDERING SYSTEM & VIEW TOGGLERS
// ==========================================

function switchView(targetView) {
  const libView = document.getElementById('view-lib');
  const playerView = document.getElementById('view-player');

  state.view = targetView;

  if (targetView === 'lib') {
    playerView.className = "view enter-right";
    libView.className = "view active";
  } else {
    libView.className = "view exit-left";
    playerView.className = "view active";
    
    // Smooth scroll up-next list back to start when entering player
    const scroller = document.getElementById('up-next-scroller');
    if (scroller) scroller.scrollLeft = 0;
  }
  renderAll();
}

function renderAll() {
  renderLibraryGrid();
  renderMiniPlayer();
  renderPlayerView();
}

function renderLibraryGrid() {
  const grid = document.getElementById('library-grid');
  const emptyState = document.getElementById('empty-state');
  const trackCountHeader = document.getElementById('track-count-header');

  // Filter based on search query
  const query = state.search.trim().toLowerCase();
  const filteredIndices = state.displayOrder.filter(idx => {
    const track = state.tracks[idx];
    return track.title.toLowerCase().includes(query) || track.artist.toLowerCase().includes(query);
  });

  if (state.tracks.length === 0) {
    grid.style.display = 'none';
    trackCountHeader.style.display = 'none';
    emptyState.style.display = 'flex';
    return;
  }

  emptyState.style.display = 'none';
  grid.style.display = 'grid';
  trackCountHeader.style.display = 'block';
  trackCountHeader.textContent = `${state.tracks.length} TRACK${state.tracks.length === 1 ? '' : 'S'}`;

  // Build grid items
  grid.innerHTML = '';
  filteredIndices.forEach(trackIndex => {
    const track = state.tracks[trackIndex];
    if (!track) return;

    const isNowPlayingThis = (state.idx !== -1 && state.queue[state.idx] === trackIndex);
    const isCurrentlyPlaying = isNowPlayingThis && state.playing;

    const card = document.createElement('div');
    card.id = `card-track-${track.id}`;
    card.className = `track-card ${isNowPlayingThis ? 'now-playing' : ''}`;

    // Compute layout footer row details
    let footerRowContent = '';
    if (isNowPlayingThis) {
      footerRowContent = `
        <div class="card-eq-anim ${isCurrentlyPlaying ? 'running' : ''}">
          <div class="eq-b"></div>
          <div class="eq-b"></div>
          <div class="eq-b"></div>
        </div>
      `;
    } else {
      footerRowContent = `<span class="card-remove-text">hold to remove</span>`;
    }

    card.innerHTML = `
      <div class="card-art-box">
        <img class="img-art" src="${track.artwork || track.thumbUrl}" alt="" loading="lazy" />
      </div>
      <div class="card-info">
        <div class="card-title">${escapeHTML(track.title)}</div>
        <div class="card-artist">${escapeHTML(track.artist)}</div>
      </div>
      <div class="card-footer">
        ${footerRowContent}
      </div>

      <!-- Delete Hold confirmation overlay -->
      <div id="hold-overlay-${track.id}" class="card-hold-overlay">
        <div class="hold-msg">Remove track?</div>
        <div class="hold-actions">
          <button class="btn-hold-sub keep" id="btn-keep-${track.id}">Keep</button>
          <button class="btn-hold-sub remove" id="btn-rem-${track.id}">Remove</button>
        </div>
      </div>
    `;

    // Long press and action events attachment
    let timer = null;
    let isClickPrevented = false;

    const cancelPress = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    // Card general trigger selection
    card.addEventListener('pointerdown', (e) => {
      // Only trigger on left clicks/pointers
      if (e.button !== 0) return;
      isClickPrevented = false;
      
      timer = setTimeout(() => {
        isClickPrevented = true;
        // Show delete confirm overlay
        const overlay = document.getElementById(`hold-overlay-${track.id}`);
        if (overlay) overlay.classList.add('active');
      }, 600);
    });

    card.addEventListener('pointerup', (e) => {
      cancelPress();
      // If we met criteria and clicked cleanly
      if (!isClickPrevented) {
        // Prevent click if clicking inside active cancel/confirm buttons
        if (e.target.closest('.card-hold-overlay')) return;

        const queueIndex = state.queue.indexOf(trackIndex);
        if (queueIndex !== -1) {
          loadAndPlay(queueIndex);
        }
      }
    });

    card.addEventListener('pointermove', cancelPress);
    card.addEventListener('pointerleave', cancelPress);

    // Overlay action buttons listeners
    card.querySelector(`#btn-keep-${track.id}`).addEventListener('click', (e) => {
      e.stopPropagation();
      const overlay = document.getElementById(`hold-overlay-${track.id}`);
      if (overlay) overlay.classList.remove('active');
    });

    card.querySelector(`#btn-rem-${track.id}`).addEventListener('click', async (e) => {
      e.stopPropagation();
      await deleteTrackItem(track.id);
    });

    grid.appendChild(card);
  });
}

function renderMiniPlayer() {
  const mini = document.getElementById('mini-player');
  const miniTitle = document.getElementById('mini-title');
  const miniArtist = document.getElementById('mini-artist');
  const miniImg = document.getElementById('mini-img');
  const playIcon = document.getElementById('mini-play-icon');
  const pauseIcon = document.getElementById('mini-pause-icon');

  if (state.idx === -1 || state.tracks.length === 0) {
    mini.style.display = 'none';
    return;
  }

  // Active track
  const trackIdx = state.queue[state.idx];
  const track = state.tracks[trackIdx];
  if (!track) {
    mini.style.display = 'none';
    return;
  }

  mini.style.display = 'flex';
  miniTitle.textContent = track.title;
  miniArtist.textContent = track.artist;
  miniImg.src = track.artwork || track.thumbUrl;

  if (state.playing) {
    playIcon.style.display = 'none';
    pauseIcon.style.display = 'block';
  } else {
    playIcon.style.display = 'block';
    pauseIcon.style.display = 'none';
  }
}

function renderPlayerView() {
  const pTitle = document.getElementById('player-title');
  const pArtist = document.getElementById('player-artist');
  const pArtImg = document.getElementById('player-art');
  const pPlayIcon = document.getElementById('player-play-icon');
  const pPauseIcon = document.getElementById('player-pause-icon');
  const pArtContainer = pArtImg ? pArtImg.closest('.art-container') : null;

  if (state.idx === -1 || state.tracks.length === 0) {
    return;
  }

  const trackIdx = state.queue[state.idx];
  const track = state.tracks[trackIdx];
  if (!track) return;

  pTitle.textContent = track.title;
  pArtist.textContent = track.artist;

  // Render crossfading on startup immediately if src is empty
  if (!pArtImg.src || pArtImg.src === window.location.href) {
    pArtImg.src = track.artwork || track.thumbUrl;
  }

  if (state.playing) {
    pPlayIcon.style.display = 'none';
    pPauseIcon.style.display = 'block';
    if (pArtContainer) pArtContainer.style.transform = 'scale(1.03)';
  } else {
    pPlayIcon.style.display = 'block';
    pPauseIcon.style.display = 'none';
    if (pArtContainer) pArtContainer.style.transform = 'scale(1)';
  }

  renderTransportControls();
  renderUpNextScroller();
}

function renderTransportControls() {
  const modeBtn = document.getElementById('btn-player-mode');
  const muteBtn = document.getElementById('btn-player-mute');
  const badgeOne = document.getElementById('badge-repeat-one');

  // Loop icon logic
  if (state.mode === 'none') {
    modeBtn.className = "btn-circle btn-transport-secondary";
    badgeOne.style.display = 'none';
  } else {
    modeBtn.className = "btn-circle btn-transport-secondary active-mode";
    badgeOne.style.display = (state.mode === 'one') ? 'flex' : 'none';
  }

  // Set mute color focus
  if (state.muted) {
    muteBtn.classList.add('mute-active');
  } else {
    muteBtn.classList.remove('mute-active');
  }
}

function renderUpNextScroller() {
  const scroller = document.getElementById('up-next-scroller');
  scroller.innerHTML = '';

  if (state.queue.length <= 1) {
    scroller.innerHTML = '<div style="font-size: 11px; color: var(--text3); padding: 8px 4px;">Queue is empty</div>';
    return;
  }

  // Get up to 8 subsequent tracks in the queue list
  const nextList = [];
  for (let i = 1; i <= 8; i++) {
    const qIdx = (state.idx + i) % state.queue.length;
    // Circular bounds check
    if (qIdx === state.idx && state.queue.length < 8) {
      break;
    }
    nextList.push({ qIdx, trackIdx: state.queue[qIdx] });

    // Stop wrapping if loop modes are disabled
    if (qIdx === state.queue.length - 1 && state.mode !== 'all' && state.mode !== 'shuffle') {
      break;
    }
  }

  nextList.forEach((item) => {
    const track = state.tracks[item.trackIdx];
    if (!track) return;

    const div = document.createElement('div');
    div.className = 'up-next-item';
    div.innerHTML = `
      <img class="up-next-thumb" src="${track.artwork || track.thumbUrl}" alt="" />
      <div class="up-next-title">${escapeHTML(track.title)}</div>
    `;

    div.addEventListener('click', () => {
      loadAndPlay(item.qIdx);
    });

    scroller.appendChild(div);
  });
}

// ==========================================
// 8. IMPORT FLOWS INTERACTIVE LOGIC
// ==========================================

async function triggerImportFilesSelection(filesList) {
  if (!filesList || filesList.length === 0) return;

  // Show loading during initial parse
  const loader = document.getElementById('loading-screen');
  loader.querySelector('p').textContent = "Parsing audio files...";
  loader.classList.add('active');

  const pendingTracks = [];

  for (let i = 0; i < filesList.length; i++) {
    const file = filesList[i];
    
    // Validate types according to precise requirements
    const isAudio = file.type.startsWith('audio/');
    const isVideo = file.type.startsWith('video/');
    const extMatch = /\.(mp3|m4a|flac|wav|mp4|mov|webm|ogg|aac|opus)$/i.test(file.name);

    if (isAudio || isVideo || extMatch) {
      try {
        const id3Tags = await parseID3Tags(file);
        
        let finalTitle = id3Tags.title || '';
        if (!finalTitle) {
          // Fallback title to filename minus extension
          finalTitle = file.name.substring(0, file.name.lastIndexOf('.')) || file.name;
        }

        const finalArtist = id3Tags.artist || 'Unknown Artist';

        pendingTracks.push({
          id: Math.random().toString(36).substring(2, 9),
          file,
          title: finalTitle,
          artist: finalArtist,
          album: id3Tags.album || '',
          artwork: id3Tags.artwork || null
        });
      } catch (err) {
        console.error("Single file parse crash:", err);
      }
    }
  }

  loader.classList.remove('active');

  if (pendingTracks.length === 0) {
    return;
  }

  // Open Bottom Sheet Import Modal
  showImportSheetModal(pendingTracks);
}

function showImportSheetModal(pendingList) {
  state.pendingImport = pendingList;

  const backdrop = document.getElementById('import-sheet-backdrop');
  const titleEl = document.getElementById('import-sheet-title');
  const listContainer = document.getElementById('import-sheet-list');

  titleEl.textContent = `Add ${pendingList.length} track${pendingList.length === 1 ? '' : 's'}`;
  listContainer.innerHTML = '';

  pendingList.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = 'import-row';

    // Fallback icon placeholder for thumbnails
    const artSrc = item.artwork || `data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="%237a7470" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="feather feather-music"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`;

    row.innerHTML = `
      <img class="import-thumb" src="${artSrc}" alt="" />
      <div class="import-inputs">
        <input type="text" class="import-input-field title" id="import-title-${item.id}" placeholder="Title" value="${escapeHTML(item.title)}" />
        <input type="text" class="import-input-field artist" id="import-artist-${item.id}" placeholder="Artist" value="${escapeHTML(item.artist)}" />
      </div>
    `;

    // Connect reactive state updates on text-input changes
    row.querySelector(`#import-title-${item.id}`).addEventListener('input', (e) => {
      state.pendingImport[index].title = e.target.value;
    });

    row.querySelector(`#import-artist-${item.id}`).addEventListener('input', (e) => {
      state.pendingImport[index].artist = e.target.value;
    });

    listContainer.appendChild(row);
  });

  backdrop.classList.add('active');
}

function closeImportSheetModal() {
  const backdrop = document.getElementById('import-sheet-backdrop');
  backdrop.classList.remove('active');
  state.pendingImport = null;

  // Clear file input
  const fileInput = document.getElementById('hidden-file-input');
  if (fileInput) fileInput.value = '';
}

async function handleConfirmImportAdd() {
  if (!state.pendingImport || state.pendingImport.length === 0) return;

  const loader = document.getElementById('loading-screen');
  loader.querySelector('p').textContent = "Saving to library…";
  loader.classList.add('active');

  const itemsToAdd = state.pendingImport;
  closeImportSheetModal();

  for (let i = 0; i < itemsToAdd.length; i++) {
    const item = itemsToAdd[i];
    try {
      const arrayBuffer = await item.file.arrayBuffer();

      // Clean up final descriptions
      const trackTitle = item.title.trim() || item.file.name;
      const trackArtist = item.artist.trim() || 'Unknown Artist';

      // Generate deterministic lovely visual thumbnail
      const customThumb = generateThumbnail(item.file.name, item.file.size, trackTitle);

      const trackPayload = {
        id: item.id,
        fileName: item.file.name,
        fileType: item.file.type || 'audio/mpeg',
        fileData: arrayBuffer,
        title: trackTitle,
        artist: trackArtist,
        album: item.album || '',
        artwork: item.artwork || null, // data URL format
        thumbUrl: customThumb,
        added: Date.now()
      };

      // Put to db
      await dbSave(trackPayload);

      // Add to runtime state list reconstuct
      state.tracks.push({
        id: trackPayload.id,
        file: item.file,
        title: trackPayload.title,
        artist: trackPayload.artist,
        album: trackPayload.album,
        artwork: trackPayload.artwork,
        thumbUrl: trackPayload.thumbUrl,
        added: trackPayload.added
      });

    } catch (saveError) {
      console.error("Error saving track Payload:", saveError);
    }
  }

  rebuildOrder();
  loader.classList.remove('active');
  renderAll();
}

async function deleteTrackItem(id) {
  try {
    // 1. Determine active track before deletion of any array items
    let currentTrackId = null;
    if (state.idx >= 0 && state.idx < state.queue.length) {
      const activeIdx = state.queue[state.idx];
      if (state.tracks[activeIdx]) {
        currentTrackId = state.tracks[activeIdx].id;
      }
    }

    const wasActiveDeleted = (currentTrackId === id);

    // 2. Delete from IndexedDB store
    await dbDelete(id);

    // 3. Splice from state.tracks
    const trackIndexInTracks = state.tracks.findIndex(t => t.id === id);
    if (trackIndexInTracks !== -1) {
      state.tracks.splice(trackIndexInTracks, 1);
    }

    // 4. If the active track was deleted, reset player
    if (wasActiveDeleted) {
      audio.pause();
      state.playing = false;
      state.idx = -1;
      if (state.currentBlobUrl) {
        URL.revokeObjectURL(state.currentBlobUrl);
        state.currentBlobUrl = null;
      }
      audio.src = '';
      currentTrackId = null;
    }

    // 5. Rebuild order safely using the correct surviving track ID
    rebuildOrder(currentTrackId);

    renderAll();
  } catch (err) {
    console.error("Delete operations failed:", err);
  }
}

// Ensure clean HTML escapes to prevent layout disruptions
function escapeHTML(str) {
  if (!str) return '';
  return str.replace(/[&<>'"]/g, 
    tag => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
    }[tag] || tag)
  );
}

// ==========================================
// 9. DRAG & DROP TRACKERS
// ==========================================

function setupDragAndDrop() {
  const body = document.body;
  const overlay = document.getElementById('drag-drop-overlay');

  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    state.dragCounter++;
    if (state.dragCounter === 1) {
      overlay.classList.add('active');
    }
  });

  window.addEventListener('dragover', (e) => {
    // Required to receive dropping coordinates
    e.preventDefault();
  });

  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    state.dragCounter--;
    if (state.dragCounter === 0) {
      overlay.classList.remove('active');
    }
  });

  window.addEventListener('drop', (e) => {
    e.preventDefault();
    state.dragCounter = 0;
    overlay.classList.remove('active');

    if (e.dataTransfer && e.dataTransfer.files) {
      triggerImportFilesSelection(e.dataTransfer.files);
    }
  });
}

// ==========================================
// 10. SCRUBBER COUPLINGS & TIMERS
// ==========================================

function setupScrubber() {
  const container = document.getElementById('scrubber-container');
  const progress = document.getElementById('scrubber-progress');
  const thumb = document.getElementById('scrubber-thumb');
  const timeElapsed = document.getElementById('time-elapsed');
  const timeTotal = document.getElementById('time-total');

  let isScrubbing = false;

  function getScrubPercent(clientX) {
    const rect = container.getBoundingClientRect();
    const x = clientX - rect.left;
    const progress_pct = Math.max(0, Math.min(1, x / rect.width));
    return progress_pct;
  }

  function startScrub() {
    isScrubbing = true;
    container.classList.add('scrubbing');
  }

  function updateScrub(pct) {
    progress.style.width = (pct * 100) + '%';
    thumb.style.left = (pct * 100) + '%';
    if (audio.duration && !isNaN(audio.duration)) {
      timeElapsed.textContent = formatTime(pct * audio.duration);
    }
  }

  function endScrub(pct) {
    if (isScrubbing) {
      isScrubbing = false;
      container.classList.remove('scrubbing');
      if (audio.duration && !isNaN(audio.duration)) {
        audio.currentTime = pct * audio.duration;
      }
    }
  }

  // Pointer interaction
  container.addEventListener('pointerdown', (e) => {
    wakeAudioContext();
    container.setPointerCapture(e.pointerId);
    startScrub();
    const pct = getScrubPercent(e.clientX);
    updateScrub(pct);
  });

  container.addEventListener('pointermove', (e) => {
    if (isScrubbing) {
      const pct = getScrubPercent(e.clientX);
      updateScrub(pct);
    }
  });

  container.addEventListener('pointerup', (e) => {
    if (isScrubbing) {
      const pct = getScrubPercent(e.clientX);
      endScrub(pct);
    }
  });

  // Touch manual non-passive events coupling
  container.addEventListener('touchstart', (e) => {
    wakeAudioContext();
    e.preventDefault(); // blocks page scrolls
    startScrub();
    const pct = getScrubPercent(e.touches[0].clientX);
    updateScrub(pct);
  }, { passive: false });

  container.addEventListener('touchmove', (e) => {
    if (isScrubbing) {
      e.preventDefault();
      const pct = getScrubPercent(e.touches[0].clientX);
      updateScrub(pct);
    }
  }, { passive: false });

  container.addEventListener('touchend', (e) => {
    if (isScrubbing) {
      const cliX = e.changedTouches ? e.changedTouches[0].clientX : 0;
      const pct = getScrubPercent(cliX);
      endScrub(pct);
    }
  }, { passive: false });

  // Update ticks hook
  audio.addEventListener('timeupdate', () => {
    if (!isScrubbing && audio.duration && !isNaN(audio.duration)) {
      const progress_pct = audio.currentTime / audio.duration;
      progress.style.width = (progress_pct * 100) + '%';
      thumb.style.left = (progress_pct * 100) + '%';
      timeElapsed.textContent = formatTime(audio.currentTime);
    }
  });

  audio.addEventListener('durationchange', () => {
    if (audio.duration && !isNaN(audio.duration)) {
      timeTotal.textContent = formatTime(audio.duration);
    }
  });

  audio.addEventListener('loadedmetadata', () => {
    if (audio.duration && !isNaN(audio.duration)) {
      timeTotal.textContent = formatTime(audio.duration);
    }
  });
}

function setupAudioEventListeners() {
  audio.addEventListener('play', () => {
    state.playing = true;
    renderAll();
  });

  audio.addEventListener('pause', () => {
    state.playing = false;
    renderAll();
  });

  audio.addEventListener('ended', () => {
    if (state.mode === 'one') {
      audio.currentTime = 0;
      audio.play().catch(() => {});
    } else {
      nextTrack();
    }
  });
}

// ==========================================
// 11. SWIPE RECOGNITION (Player View)
// ==========================================

function setupSwipeGestures() {
  const pLayout = document.getElementById('view-player');
  let sX = 0;
  let sY = 0;

  pLayout.addEventListener('touchstart', (e) => {
    sX = e.touches[0].clientX;
    sY = e.touches[0].clientY;
  }, { passive: true });

  pLayout.addEventListener('touchend', (e) => {
    const dX = e.changedTouches[0].clientX - sX;
    const dY = e.changedTouches[0].clientY - sY;
    
    // Horizontal skip threshold
    if (Math.abs(dX) > 60 && Math.abs(dX) > Math.abs(dY) * 1.5) {
      if (dX > 0) {
        prevTrack();
      } else {
        nextTrack();
      }
    }
  }, { passive: true });
}

// ==========================================
// 12. BOOT/INIT BINDING PROCESS
// ==========================================

async function bootApp() {
  try {
    // 1. Storage Init
    await initDB();

    // 2. Load stored items
    const records = await dbLoadAll();
    
    // Reconstruct File instances
    state.tracks = records.map(record => {
      const file = new File([record.fileData], record.fileName, { type: record.fileType });
      return {
        id: record.id,
        file: file,
        title: record.title,
        artist: record.artist,
        album: record.album,
        artwork: record.artwork,
        thumbUrl: record.thumbUrl,
        added: record.added
      };
    });

    // Sort order
    rebuildOrder();

    // Setup media hooks
    setupMediaSession();
    setupAudioEventListeners();

    // Hide loader
    document.getElementById('loading-screen').classList.remove('active');
    document.getElementById('app-container').style.display = 'block';

    // Initial render
    renderAll();
  } catch (err) {
    console.error("Boot process failed:", err);
    document.getElementById('loading-screen').querySelector('p').textContent = "Initialization failed. Refresh page.";
  }
}

// Bind interactive click handlers & key triggers
function bindEventListeners() {
  // Navigation
  document.getElementById('btn-player-back').addEventListener('click', () => {
    switchView('lib');
  });

  document.getElementById('mini-player-card').addEventListener('click', () => {
    switchView('player');
  });

  // Transport elements click couplings
  document.getElementById('btn-player-play-pause').addEventListener('click', togglePlay);
  document.getElementById('mini-play-pause-btn').addEventListener('click', (e) => {
    e.stopPropagation(); // prevent opening player
    togglePlay();
  });

  document.getElementById('btn-player-next').addEventListener('click', nextTrack);
  document.getElementById('btn-player-prev').addEventListener('click', prevTrack);

  // Playback modes loop
  document.getElementById('btn-player-mode').addEventListener('click', () => {
    const listModes = ['none', 'all', 'one', 'shuffle'];
    const curIdx = listModes.indexOf(state.mode);
    const nextIdx = (curIdx + 1) % listModes.length;
    state.mode = listModes[nextIdx];
    localStorage.setItem('muse-mode', state.mode);
    rebuildOrder();
    renderAll();
  });

  // Mute volume control toggle
  document.getElementById('btn-player-mute').addEventListener('click', () => {
    state.muted = !state.muted;
    audio.muted = state.muted;
    renderTransportControls();
  });

  // Sort Menu Popovers
  const sortBtn = document.getElementById('btn-sort');
  const sortPop = document.getElementById('sort-popover');
  
  sortBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    sortPop.classList.toggle('open');
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.popover-wrapper')) {
      sortPop.classList.remove('open');
    }
  });

  sortPop.querySelectorAll('.popover-item').forEach(button => {
    button.addEventListener('click', () => {
      // Toggle active states
      sortPop.querySelectorAll('.popover-item').forEach(b => b.classList.remove('active'));
      button.classList.add('active');

      const val = button.getAttribute('data-sort');
      state.sort = val;
      rebuildOrder();
      renderLibraryGrid();
      
      sortPop.classList.remove('open');
    });
  });

  // Search Collapsible Handlers
  const sBtn = document.getElementById('btn-search-toggle');
  const sContainer = document.getElementById('search-container');
  const sInput = document.getElementById('search-input');
  const sClear = document.getElementById('btn-search-clear');

  sBtn.addEventListener('click', () => {
    const isCollapsed = sContainer.classList.contains('collapsed');
    if (isCollapsed) {
      sContainer.classList.remove('collapsed');
      sContainer.classList.add('open');
      setTimeout(() => {
        sInput.focus();
      }, 280);
    } else {
      sContainer.classList.remove('open');
      sContainer.classList.add('collapsed');
      sInput.value = '';
      state.search = '';
      sClear.style.display = 'none';
      renderLibraryGrid();
    }
  });

  sInput.addEventListener('input', (e) => {
    state.search = e.target.value;
    sClear.style.display = state.search ? 'flex' : 'none';
    renderLibraryGrid();
  });

  sClear.addEventListener('click', () => {
    sInput.value = '';
    state.search = '';
    sClear.style.display = 'none';
    sInput.focus();
    renderLibraryGrid();
  });

  // Import activations
  const fileInput = document.getElementById('hidden-file-input');
  
  document.getElementById('btn-import').addEventListener('click', () => {
    fileInput.click();
  });

  document.getElementById('btn-empty-import').addEventListener('click', () => {
    fileInput.click();
  });

  fileInput.addEventListener('change', (e) => {
    triggerImportFilesSelection(e.target.files);
  });

  // Modal actions
  document.getElementById('btn-sheet-close').addEventListener('click', closeImportSheetModal);
  document.getElementById('btn-sheet-cancel').addEventListener('click', closeImportSheetModal);
  document.getElementById('btn-sheet-add').addEventListener('click', handleConfirmImportAdd);

  // Close sheet clicking outside backup
  document.getElementById('import-sheet-backdrop').addEventListener('click', (e) => {
    if (e.target === document.getElementById('import-sheet-backdrop')) {
      closeImportSheetModal();
    }
  });
}

// Initialize boot setup
document.addEventListener('DOMContentLoaded', () => {
  bindEventListeners();
  setupDragAndDrop();
  setupScrubber();
  setupSwipeGestures();
  bootApp();
});
