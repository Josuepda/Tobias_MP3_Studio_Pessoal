/**
 * Tobias MP3 Studio (Versão Pessoal 100% Client-Side)
 * - Sem PHP, sem login, sem servidor e sem histórico.
 * - Preview ao vivo de EQ 3 bandas, Ganho, Velocidade, Fade In/Out, Normalizar 0 dB e Reverso.
 * - Exportação de MP3 (lamejs) + Metadados ID3v2.3 & Capa (browser-id3-writer).
 */

document.addEventListener('DOMContentLoaded', () => {
    const el = (id) => document.getElementById(id);

    const fileInput       = el('localMp3Input');
    const loadedBadge     = el('loadedFileBadge');
    const emptyStateCard  = el('emptyStateCard');
    const workspace       = el('editorWorkspace');
    const timerBadge      = el('editorTimer');
    const liveGainBadge   = el('liveGainBadge');
    const reverseBadge    = el('reverseBadge');
    const audioPanel      = el('audioEffectsPanel');
    const chkMetadataOnly = el('chkMetadataOnly');

    // Regista Service Worker (PWA) quando alojado em HTTPS/localhost (permite instalar no telemóvel)
    if ('serviceWorker' in navigator && window.location.protocol !== 'file:') {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    // Aviso amigável se aberto diretamente via file:// (limitação de CORS do navegador ao fazer fetch local)
    if (window.location.protocol === 'file:') {
        el('fileProtocolHint')?.classList.remove('d-none');
    }

    // Botão Play/Pause dinâmico
    const btnPlayPause    = el('btnPlayPause');
    const playPauseIcon   = el('playPauseIcon');
    const playPauseText   = el('playPauseText');

    // Controlos de transporte e efeitos
    const trimStartInput  = el('trimStart');
    const trimEndInput    = el('trimEnd');
    const gainRange       = el('gainRange');
    const gainLabel       = el('gainLabel');
    const speedRange      = el('speedRange');
    const speedLabel      = el('speedLabel');
    const bitrateSelect   = el('bitrateSelect');
    const eqPreset        = el('eqPreset');
    const eqBass          = el('eqBass');
    const eqMid           = el('eqMid');
    const eqTreble        = el('eqTreble');
    const fadeInRange     = el('fadeInRange');
    const fadeOutRange    = el('fadeOutRange');
    const chkNormalize    = el('chkNormalize');
    const chkReverse      = el('chkReverse');
    const screamingCat    = el('screamingCatIcon');

    // Metadados
    const metaTitulo      = el('metaTitulo');
    const metaArtista     = el('metaArtista');
    const metaAlbum       = el('metaAlbum');
    const metaGenero      = el('metaGenero');
    const metaAno         = el('metaAno');
    const metaNotas       = el('metaNotas');
    const metaCoverSelect = el('metaCoverSelect');
    const customCoverIn   = el('customCoverInput');
    const coverPreview    = el('coverPreview');

    // Estado em cache
    let currentFile = null;
    let rawArrayBuffer = null;
    let cachedAudioBuffer = null;
    let cachedPeak = 1.0;
    let currentObjectUrl = null;
    let cachedReversedUrl = null;
    let customCoverBuffer = null;
    let wavesurfer = null;
    let wsRegions = null;
    let activeRegion = null;
    let totalDuration = 0;

    // Contexto Web Audio ao vivo
    let liveAudioCtx = null;
    let liveNodes = null;
    let attachedMediaEl = null;
    let fadeRafId = null;

    const EQ_PRESETS = {
        flat:  { bass: 0,  mid: 0,  treble: 0 },
        bass:  { bass: 8,  mid: -1, treble: 2 },
        vocal: { bass: -3, mid: 6,  treble: 3 },
        lofi:  { bass: 4,  mid: 2,  treble: -8 }
    };

    const num = (v, fallback = 0) => {
        const parsed = parseFloat(String(v ?? '').replace(',', '.'));
        return Number.isFinite(parsed) ? parsed : fallback;
    };

    const formatTime = (sec) => {
        const m = Math.floor(sec / 60);
        const s = (sec % 60).toFixed(1).padStart(4, '0');
        return `${String(m).padStart(2, '0')}:${s}`;
    };

    function setPlayButtonState(isPlaying) {
        if (!playPauseIcon || !playPauseText || !btnPlayPause) return;
        if (isPlaying) {
            playPauseIcon.className = 'bi bi-pause-fill me-1';
            playPauseText.textContent = 'Pausar';
            btnPlayPause.classList.remove('btn-primary');
            btnPlayPause.classList.add('btn-warning', 'text-dark');
        } else {
            playPauseIcon.className = 'bi bi-play-fill me-1';
            playPauseText.textContent = 'Reproduzir';
            btnPlayPause.classList.remove('btn-warning', 'text-dark');
            btnPlayPause.classList.add('btn-primary');
        }
    }

    function createEqChain(ctx, bassDb, midDb, trebleDb, gainVal) {
        const bass = ctx.createBiquadFilter();
        bass.type = 'lowshelf';
        bass.frequency.value = 100;
        bass.gain.value = bassDb;

        const mid = ctx.createBiquadFilter();
        mid.type = 'peaking';
        mid.frequency.value = 1000;
        mid.Q.value = 1.0;
        mid.gain.value = midDb;

        const treble = ctx.createBiquadFilter();
        treble.type = 'highshelf';
        treble.frequency.value = 8000;
        treble.gain.value = trebleDb;

        const gain = ctx.createGain();
        gain.gain.value = gainVal;

        bass.connect(mid);
        mid.connect(treble);
        treble.connect(gain);

        return { input: bass, output: gain, bass, mid, treble, gain };
    }

    function computeLiveFadeMultiplier(currentTime) {
        if (chkMetadataOnly.checked) return 1.0;
        const startSec  = Math.max(0, num(trimStartInput.value, 0));
        const endSec    = Math.min(totalDuration || 0, num(trimEndInput.value, totalDuration));
        const regionDur = Math.max(0.2, endSec - startSec);
        const relTime   = currentTime - startSec;

        const fadeInDur  = Math.min(num(fadeInRange.value, 0), regionDur / 2);
        const fadeOutDur = Math.min(num(fadeOutRange.value, 0), regionDur / 2);

        let mult = 1.0;
        if (fadeInDur > 0 && relTime >= 0 && relTime < fadeInDur) {
            mult = Math.min(mult, Math.max(0.001, relTime / fadeInDur));
        }
        if (fadeOutDur > 0 && relTime > (regionDur - fadeOutDur) && relTime <= regionDur) {
            mult = Math.min(mult, Math.max(0.001, (regionDur - relTime) / fadeOutDur));
        }
        return mult;
    }

    function getEffectiveLiveGain(currentTime = 0) {
        if (chkMetadataOnly.checked) return 1.0;
        const baseGain   = num(gainRange.value, 1.0);
        const normFactor = (chkNormalize.checked && cachedPeak > 0.001) ? (0.98 / cachedPeak) : 1.0;
        const fadeMult   = computeLiveFadeMultiplier(currentTime);
        return baseGain * normFactor * fadeMult;
    }

    function ensureLiveAudioChain() {
        if (!wavesurfer) return;
        const mediaEl = wavesurfer.getMediaElement();
        if (!mediaEl) return;

        if (!liveAudioCtx) {
            liveAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }
        if (liveAudioCtx.state === 'suspended') {
            liveAudioCtx.resume();
        }

        if (attachedMediaEl !== mediaEl) {
            const source = liveAudioCtx.createMediaElementSource(mediaEl);
            liveNodes = createEqChain(
                liveAudioCtx,
                num(eqBass.value, 0),
                num(eqMid.value, 0),
                num(eqTreble.value, 0),
                getEffectiveLiveGain(wavesurfer.getCurrentTime())
            );
            source.connect(liveNodes.input);
            liveNodes.output.connect(liveAudioCtx.destination);
            attachedMediaEl = mediaEl;
        }
    }

    function updateLiveFilters() {
        const curTime = wavesurfer ? wavesurfer.getCurrentTime() : 0;
        const effGain = getEffectiveLiveGain(curTime);
        if (liveGainBadge) {
            liveGainBadge.textContent = `Saída: ${Math.round(effGain * 100)}%`;
        }
        if (!liveNodes || !liveAudioCtx) return;

        const now = liveAudioCtx.currentTime;
        const off = chkMetadataOnly.checked;
        liveNodes.bass.gain.setTargetAtTime(off ? 0 : num(eqBass.value, 0), now, 0.02);
        liveNodes.mid.gain.setTargetAtTime(off ? 0 : num(eqMid.value, 0), now, 0.02);
        liveNodes.treble.gain.setTargetAtTime(off ? 0 : num(eqTreble.value, 0), now, 0.02);
        liveNodes.gain.gain.setTargetAtTime(effGain, now, 0.015);
    }

    function startLiveFadeLoop() {
        stopLiveFadeLoop();
        const tick = () => {
            if (!wavesurfer || !wavesurfer.isPlaying()) return;
            const curTime = wavesurfer.getCurrentTime();
            const effGain = getEffectiveLiveGain(curTime);
            if (liveNodes && liveAudioCtx) {
                liveNodes.gain.gain.setTargetAtTime(effGain, liveAudioCtx.currentTime, 0.015);
            }
            if (liveGainBadge) {
                liveGainBadge.textContent = `Saída: ${Math.round(effGain * 100)}%`;
            }
            fadeRafId = requestAnimationFrame(tick);
        };
        fadeRafId = requestAnimationFrame(tick);
    }

    function stopLiveFadeLoop() {
        if (fadeRafId !== null) {
            cancelAnimationFrame(fadeRafId);
            fadeRafId = null;
        }
    }

    function buildReversedWavUrl(audioBuffer) {
        const numCh = Math.min(2, audioBuffer.numberOfChannels);
        const sr = audioBuffer.sampleRate;
        const len = audioBuffer.length;
        const dataSize = len * numCh * 2;
        const buf = new ArrayBuffer(44 + dataSize);
        const view = new DataView(buf);

        const writeStr = (off, str) => {
            for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
        };

        writeStr(0, 'RIFF');
        view.setUint32(4, 36 + dataSize, true);
        writeStr(8, 'WAVE');
        writeStr(12, 'fmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, numCh, true);
        view.setUint32(24, sr, true);
        view.setUint32(28, sr * numCh * 2, true);
        view.setUint16(32, numCh * 2, true);
        view.setUint16(34, 16, true);
        writeStr(36, 'data');
        view.setUint32(40, dataSize, true);

        const chData = [];
        for (let c = 0; c < numCh; c++) chData.push(audioBuffer.getChannelData(c));

        let offset = 44;
        for (let i = len - 1; i >= 0; i--) {
            for (let c = 0; c < numCh; c++) {
                const s = Math.max(-1, Math.min(1, chData[c][i]));
                view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
                offset += 2;
            }
        }

        return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    }

    function initWaveSurfer(url) {
        if (wavesurfer) wavesurfer.destroy();
        stopLiveFadeLoop();
        attachedMediaEl = null;
        liveNodes = null;
        setPlayButtonState(false);

        wsRegions = WaveSurfer.Regions.create();
        wavesurfer = WaveSurfer.create({
            container: '#waveform',
            backend: 'MediaElement',
            waveColor: '#94a3b8',
            progressColor: '#f59e0b',
            cursorColor: '#ffffff',
            barWidth: 2,
            barGap: 1,
            barRadius: 2,
            height: 120,
            url: url,
            plugins: [wsRegions],
        });

        wavesurfer.on('ready', (duration) => {
            totalDuration = duration;
            trimStartInput.value = '0.0';
            trimStartInput.max = duration.toFixed(1);
            trimEndInput.value = duration.toFixed(1);
            trimEndInput.max = duration.toFixed(1);
            timerBadge.textContent = `00:00.0 / ${formatTime(duration)}`;

            wsRegions.clearRegions();
            activeRegion = wsRegions.addRegion({
                start: 0,
                end: duration,
                color: 'rgba(245, 158, 11, 0.22)',
                drag: true,
                resize: true,
            });
            wavesurfer.setPlaybackRate(chkMetadataOnly.checked ? 1.0 : num(speedRange.value, 1.0));
            updateLiveFilters();
        });

        const onPlaying = () => {
            ensureLiveAudioChain();
            setPlayButtonState(true);
            updateLiveFilters();
            startLiveFadeLoop();
        };
        const onStopped = () => {
            setPlayButtonState(false);
            stopLiveFadeLoop();
            updateLiveFilters();
        };

        wavesurfer.on('play', onPlaying);
        wavesurfer.on('pause', onStopped);
        wavesurfer.on('finish', onStopped);

        const mediaEl = wavesurfer.getMediaElement();
        if (mediaEl) {
            mediaEl.addEventListener('play', onPlaying);
            mediaEl.addEventListener('pause', onStopped);
            mediaEl.addEventListener('ended', onStopped);
        }

        wavesurfer.on('timeupdate', (t) => {
            timerBadge.textContent = `${formatTime(t)} / ${formatTime(totalDuration)}`;
        });

        wsRegions.on('region-updated', (region) => {
            activeRegion = region;
            trimStartInput.value = region.start.toFixed(1);
            trimEndInput.value = region.end.toFixed(1);
            updateLiveFilters();
        });
    }

    async function getDecodedAudioBuffer() {
        if (cachedAudioBuffer) return cachedAudioBuffer;
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        cachedAudioBuffer = await ctx.decodeAudioData(rawArrayBuffer.slice(0));
        await ctx.close();

        let peak = 0;
        const channels = Math.min(2, cachedAudioBuffer.numberOfChannels);
        for (let ch = 0; ch < channels; ch++) {
            const data = cachedAudioBuffer.getChannelData(ch);
            for (let i = 0; i < data.length; i++) {
                const abs = data[i] < 0 ? -data[i] : data[i];
                if (abs > peak) peak = abs;
            }
        }
        cachedPeak = peak > 0.001 ? peak : 1.0;
        return cachedAudioBuffer;
    }

    fileInput.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;

        currentFile = file;
        cachedAudioBuffer = null;
        cachedPeak = 1.0;
        if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
        if (cachedReversedUrl) {
            URL.revokeObjectURL(cachedReversedUrl);
            cachedReversedUrl = null;
        }
        chkReverse.checked = false;
        reverseBadge?.classList.add('d-none');
        currentObjectUrl = URL.createObjectURL(file);

        loadedBadge.textContent = `Ficheiro: ${file.name} (${(file.size / 1048576).toFixed(2)} MB)`;
        loadedBadge.classList.remove('d-none');
        emptyStateCard?.classList.add('d-none');
        workspace.classList.remove('d-none');

        metaTitulo.value = file.name.replace(/\.mp3$/i, '');

        if (window.jsmediatags) {
            window.jsmediatags.read(file, {
                onSuccess: (tag) => {
                    const t = tag.tags || {};
                    if (t.title)  metaTitulo.value  = t.title;
                    if (t.artist) metaArtista.value = t.artist;
                    if (t.album)  metaAlbum.value   = t.album;
                    if (t.genre)  metaGenero.value  = t.genre;
                    if (t.year)   metaAno.value     = parseInt(t.year, 10) || metaAno.value;
                }
            });
        }

        initWaveSurfer(currentObjectUrl);
        rawArrayBuffer = await file.arrayBuffer();
        getDecodedAudioBuffer().then(() => updateLiveFilters()).catch(() => {});
    });

    function togglePlayPause() {
        if (!wavesurfer) return;
        ensureLiveAudioChain();
        wavesurfer.playPause();
    }

    document.addEventListener('keydown', (e) => {
        if (e.code === 'Space' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
            if (wavesurfer && !workspace.classList.contains('d-none')) {
                e.preventDefault();
                togglePlayPause();
            }
        }
    });

    btnPlayPause.addEventListener('click', togglePlayPause);
    el('btnStop').addEventListener('click', () => {
        if (wavesurfer) {
            wavesurfer.stop();
            setPlayButtonState(false);
            stopLiveFadeLoop();
        }
    });
    el('btnPlaySelection').addEventListener('click', () => {
        if (!wavesurfer) return;
        ensureLiveAudioChain();
        if (activeRegion) activeRegion.play();
        else wavesurfer.play();
    });
    el('zoomRange').addEventListener('input', (e) => wavesurfer && wavesurfer.zoom(Number(e.target.value)));

    const syncRegion = () => {
        if (!activeRegion) return;
        let s = Math.max(0, num(trimStartInput.value, 0));
        let e = Math.min(totalDuration, num(trimEndInput.value, totalDuration));
        if (s >= e) s = Math.max(0, e - 0.5);
        activeRegion.setOptions({ start: s, end: e });
        updateLiveFilters();
    };
    trimStartInput.addEventListener('change', syncRegion);
    trimEndInput.addEventListener('change', syncRegion);

    // Botões rápidos -1s / +1s para facilitar o ajuste fino do corte em telemóveis
    document.querySelectorAll('[data-trim-step]').forEach(btn => {
        btn.addEventListener('click', () => {
            const target = el(btn.getAttribute('data-target'));
            const step = num(btn.getAttribute('data-trim-step'), 0);
            if (!target) return;
            const next = Math.max(0, Math.min(totalDuration || 9999, num(target.value, 0) + step));
            target.value = next.toFixed(1);
            syncRegion();
        });
    });

    gainRange.addEventListener('input', () => {
        const val = num(gainRange.value, 1.0);
        gainLabel.textContent = `${Math.round(val * 100)}%`;
        screamingCat.classList.toggle('d-none', val <= 1.2);
        updateLiveFilters();
    });

    speedRange.addEventListener('input', () => {
        const rate = num(speedRange.value, 1.0);
        speedLabel.textContent = `${rate.toFixed(2).replace(/0$/, '')}x`;
        if (wavesurfer && !chkMetadataOnly.checked) wavesurfer.setPlaybackRate(rate);
    });

    const syncEqLabels = () => {
        el('eqBassLabel').textContent   = `${eqBass.value > 0 ? '+' : ''}${eqBass.value} dB`;
        el('eqMidLabel').textContent    = `${eqMid.value > 0 ? '+' : ''}${eqMid.value} dB`;
        el('eqTrebleLabel').textContent = `${eqTreble.value > 0 ? '+' : ''}${eqTreble.value} dB`;
        updateLiveFilters();
    };
    [eqBass, eqMid, eqTreble].forEach(inp => inp.addEventListener('input', syncEqLabels));

    eqPreset.addEventListener('change', () => {
        const p = EQ_PRESETS[eqPreset.value] || EQ_PRESETS.flat;
        eqBass.value = p.bass;
        eqMid.value = p.mid;
        eqTreble.value = p.treble;
        syncEqLabels();
    });

    fadeInRange.addEventListener('input', () => {
        el('fadeInLabel').textContent = `${num(fadeInRange.value, 0).toFixed(1)}s`;
        updateLiveFilters();
    });
    fadeOutRange.addEventListener('input', () => {
        el('fadeOutLabel').textContent = `${num(fadeOutRange.value, 0).toFixed(1)}s`;
        updateLiveFilters();
    });

    chkNormalize.addEventListener('change', async () => {
        if (currentFile && !cachedAudioBuffer) {
            await getDecodedAudioBuffer();
        }
        updateLiveFilters();
    });

    chkReverse.addEventListener('change', async () => {
        if (!wavesurfer || !currentFile) return;
        const wasPlaying = wavesurfer.isPlaying();
        wavesurfer.pause();

        if (chkReverse.checked) {
            reverseBadge?.classList.remove('d-none');
            if (!cachedReversedUrl) {
                const decoded = await getDecodedAudioBuffer();
                cachedReversedUrl = buildReversedWavUrl(decoded);
            }
            await wavesurfer.load(cachedReversedUrl);
        } else {
            reverseBadge?.classList.add('d-none');
            await wavesurfer.load(currentObjectUrl);
        }

        if (wasPlaying) {
            ensureLiveAudioChain();
            wavesurfer.play();
        }
    });

    chkMetadataOnly.addEventListener('change', () => {
        const off = chkMetadataOnly.checked;
        audioPanel.classList.toggle('opacity-50', off);
        audioPanel.querySelectorAll('input, select').forEach(node => node.disabled = off);
        if (wavesurfer) {
            wavesurfer.setPlaybackRate(off ? 1.0 : num(speedRange.value, 1.0));
        }
        updateLiveFilters();
    });

    el('btnResetEffects').addEventListener('click', async () => {
        const wasReversed = chkReverse.checked;
        gainRange.value = '1.0';
        speedRange.value = '1.0';
        eqPreset.value = 'flat';
        eqBass.value = '0'; eqMid.value = '0'; eqTreble.value = '0';
        fadeInRange.value = '0'; fadeOutRange.value = '0';
        chkNormalize.checked = false;
        chkReverse.checked = false;
        reverseBadge?.classList.add('d-none');
        gainRange.dispatchEvent(new Event('input'));
        speedRange.dispatchEvent(new Event('input'));
        fadeInRange.dispatchEvent(new Event('input'));
        fadeOutRange.dispatchEvent(new Event('input'));
        syncEqLabels();
        if (wasReversed && wavesurfer && currentObjectUrl) {
            await wavesurfer.load(currentObjectUrl);
        }
    });

    metaCoverSelect.addEventListener('change', () => {
        customCoverBuffer = null;
        customCoverIn.value = '';
        coverPreview.src = metaCoverSelect.selectedOptions[0].getAttribute('data-url');
    });

    customCoverIn.addEventListener('change', async (e) => {
        const img = e.target.files[0];
        if (!img) return;
        customCoverBuffer = await img.arrayBuffer();
        coverPreview.src = URL.createObjectURL(img);
    });

    async function getCoverArrayBuffer() {
        if (customCoverBuffer) return customCoverBuffer;
        try {
            const res = await fetch(metaCoverSelect.selectedOptions[0].getAttribute('data-url'));
            if (!res.ok) return null;
            return await res.arrayBuffer();
        } catch {
            // Quando aberto via file://, o navegador bloqueia fetch() local por segurança CORS
            return null;
        }
    }

    function prepareSourceBuffer(ctx, srcBuffer, startSec, sliceDuration, doReverse, doNormalize) {
        const sr = srcBuffer.sampleRate;
        const totalFrames = srcBuffer.length;
        const startFrame = Math.floor(startSec * sr);
        const frameCount = Math.max(1, Math.floor(sliceDuration * sr));
        const channels = Math.min(2, srcBuffer.numberOfChannels);
        const outBuf = ctx.createBuffer(channels, frameCount, sr);

        let peak = 0;
        for (let ch = 0; ch < channels; ch++) {
            const srcData = srcBuffer.getChannelData(ch);
            const dstData = outBuf.getChannelData(ch);
            for (let i = 0; i < frameCount; i++) {
                const idx = doReverse ? (totalFrames - 1 - (startFrame + i)) : (startFrame + i);
                const sample = srcData[idx] || 0;
                dstData[i] = sample;
                const abs = sample < 0 ? -sample : sample;
                if (abs > peak) peak = abs;
            }
        }

        if (doNormalize && peak > 0.001) {
            const normFactor = 0.98 / peak;
            for (let ch = 0; ch < channels; ch++) {
                const data = outBuf.getChannelData(ch);
                for (let i = 0; i < frameCount; i++) {
                    data[i] *= normFactor;
                }
            }
        }
        return outBuf;
    }

    function encodeAudioBufferToMp3(renderedBuffer, kbps) {
        const channels = Math.min(2, renderedBuffer.numberOfChannels);
        const encoder = new lamejs.Mp3Encoder(channels, renderedBuffer.sampleRate, kbps);
        const blockSize = 1152;
        const mp3Chunks = [];

        const leftF32 = renderedBuffer.getChannelData(0);
        const rightF32 = channels > 1 ? renderedBuffer.getChannelData(1) : null;
        const leftI16 = new Int16Array(blockSize);
        const rightI16 = channels > 1 ? new Int16Array(blockSize) : null;

        const len = leftF32.length;
        for (let i = 0; i < len; i += blockSize) {
            const count = Math.min(blockSize, len - i);
            for (let j = 0; j < count; j++) {
                const sL = Math.max(-1, Math.min(1, leftF32[i + j]));
                leftI16[j] = sL < 0 ? sL * 0x8000 : sL * 0x7FFF;
                if (rightI16) {
                    const sR = Math.max(-1, Math.min(1, rightF32[i + j]));
                    rightI16[j] = sR < 0 ? sR * 0x8000 : sR * 0x7FFF;
                }
            }
            const lSlice = count === blockSize ? leftI16 : leftI16.subarray(0, count);
            const buf = channels === 1
                ? encoder.encodeBuffer(lSlice)
                : encoder.encodeBuffer(lSlice, count === blockSize ? rightI16 : rightI16.subarray(0, count));
            if (buf.length > 0) mp3Chunks.push(buf);
        }

        const tail = encoder.flush();
        if (tail.length > 0) mp3Chunks.push(tail);
        return new Blob(mp3Chunks, { type: 'audio/mpeg' });
    }

    async function renderEditedMp3() {
        const decoded = await getDecodedAudioBuffer();
        const startSec = Math.max(0, num(trimStartInput.value, 0));
        const endSec   = Math.min(decoded.duration, num(trimEndInput.value, decoded.duration));
        const sliceDuration = Math.max(0.2, endSec - startSec);

        const speedVal  = num(speedRange.value, 1.0);
        const gainVal   = num(gainRange.value, 1.0);
        const fadeInSec = num(fadeInRange.value, 0);
        const fadeOutSec= num(fadeOutRange.value, 0);
        const doNorm    = chkNormalize.checked;
        const doRev     = chkReverse.checked;
        const kbps      = parseInt(bitrateSelect.value, 10) || 192;

        const outDuration = sliceDuration / speedVal;
        const numChannels = Math.min(2, decoded.numberOfChannels);
        const totalSamples = Math.ceil(outDuration * decoded.sampleRate);

        const offlineCtx = new OfflineAudioContext(numChannels, totalSamples, decoded.sampleRate);
        const preparedBuf = prepareSourceBuffer(offlineCtx, decoded, startSec, sliceDuration, doRev, doNorm);

        const source = offlineCtx.createBufferSource();
        source.buffer = preparedBuf;
        source.playbackRate.value = speedVal;

        const chain = createEqChain(
            offlineCtx,
            num(eqBass.value, 0),
            num(eqMid.value, 0),
            num(eqTreble.value, 0),
            gainVal
        );

        if (fadeInSec > 0) {
            const d = Math.min(fadeInSec, outDuration / 2);
            chain.gain.gain.setValueAtTime(0.001, 0);
            chain.gain.gain.linearRampToValueAtTime(gainVal, d);
        }
        if (fadeOutSec > 0) {
            const d = Math.min(fadeOutSec, outDuration / 2);
            chain.gain.gain.setValueAtTime(gainVal, Math.max(0, outDuration - d));
            chain.gain.gain.linearRampToValueAtTime(0.001, outDuration);
        }

        source.connect(chain.input);
        chain.output.connect(offlineCtx.destination);
        source.start(0);

        const rendered = await offlineCtx.startRendering();
        const mp3Blob = encodeAudioBufferToMp3(rendered, kbps);
        return await mp3Blob.arrayBuffer();
    }

    el('btnExportMp3').addEventListener('click', async () => {
        if (!currentFile) {
            Swal.fire('Atenção', 'Seleciona primeiro um ficheiro .MP3.', 'warning');
            return;
        }

        try {
            Swal.fire({
                title: 'A processar MP3...',
                text: 'O Tobias está a aplicar os efeitos e a gravar os metadados...',
                allowOutsideClick: false,
                didOpen: () => Swal.showLoading()
            });

            const mp3Buffer = chkMetadataOnly.checked ? rawArrayBuffer : await renderEditedMp3();
            const coverBuf = await getCoverArrayBuffer();
            const writer = new window.ID3Writer(mp3Buffer);

            const titulo  = metaTitulo.value.trim() || currentFile.name.replace(/\.mp3$/i, '');
            const artista = metaArtista.value.trim() || 'Desconhecido';
            const album   = metaAlbum.value.trim() || 'Single';
            const genero  = metaGenero.value.trim() || 'Geral';
            const ano     = parseInt(metaAno.value, 10) || new Date().getFullYear();
            const notas   = metaNotas.value.trim();

            writer
                .setFrame('TIT2', titulo)
                .setFrame('TPE1', [artista])
                .setFrame('TALB', album)
                .setFrame('TCON', [genero])
                .setFrame('TYER', ano);

            if (coverBuf) {
                writer.setFrame('APIC', { type: 3, data: coverBuf, description: 'Capa Tobias MP3 Studio' });
            }
            if (notas) {
                writer.setFrame('COMM', { description: 'Notas', text: notas, language: 'por' });
            }

            writer.addTag();
            const finalBlob = writer.getBlob();

            const url = URL.createObjectURL(finalBlob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${titulo}.mp3`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);

            Swal.close();
            Swal.fire('Concluído!', 'O teu MP3 editado foi descarregado com sucesso.', 'success');
        } catch (err) {
            Swal.fire('Erro', 'Falha ao processar o MP3: ' + err.message, 'error');
        }
    });
});
