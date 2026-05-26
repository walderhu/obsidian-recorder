"use strict";

const { MarkdownView, Notice, Plugin, PluginSettingTab, Setting, requestUrl } = require("obsidian");

const DEFAULT_SETTINGS = {
    apiUrl: "https://api.openai.com/v1/audio/transcriptions",
    apiKey: "",
    model: "gpt-4o-mini-transcribe",
    language: "ru",
    prompt: "Transcribe spoken Russian accurately. Preserve meaning, add readable punctuation, and do not add commentary.",
    autoStop: true,
    silenceSeconds: 5,
    silenceThreshold: 0.018
};

function encodeMultipart(value) {
    return new TextEncoder().encode(value);
}

function concatenateMultipart(chunks) {
    const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
    const result = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
    }
    return result.buffer;
}

async function createMultipartBody(audioBlob, settings) {
    const boundary = `----obsidian-recorder-${Date.now().toString(16)}`;
    const extension = audioBlob.type.includes("ogg") ? "ogg" : "webm";
    const fields = [
        ["model", settings.model],
        ["response_format", "text"]
    ];
    if (settings.language.trim()) fields.push(["language", settings.language.trim()]);
    if (settings.prompt.trim()) fields.push(["prompt", settings.prompt.trim()]);

    const chunks = [];
    for (const [name, value] of fields) {
        chunks.push(encodeMultipart(
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
        ));
    }
    chunks.push(encodeMultipart(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.${extension}"\r\n` +
        `Content-Type: ${audioBlob.type || "audio/webm"}\r\n\r\n`
    ));
    chunks.push(new Uint8Array(await audioBlob.arrayBuffer()));
    chunks.push(encodeMultipart(`\r\n--${boundary}--\r\n`));

    return {
        body: concatenateMultipart(chunks),
        contentType: `multipart/form-data; boundary=${boundary}`
    };
}

async function transcribeAudioWithRequestUrl(audioBlob, settings) {
    const multipart = await createMultipartBody(audioBlob, settings);
    const headers = { "Content-Type": multipart.contentType };
    if (settings.apiKey.trim()) {
        headers.Authorization = `Bearer ${settings.apiKey.trim()}`;
    }

    const response = await requestUrl({
        url: settings.apiUrl.trim(),
        method: "POST",
        headers,
        body: multipart.body,
        throw: false
    });
    if (response.status < 200 || response.status >= 300) {
        let message = `${response.status}`;
        try {
            const body = JSON.parse(response.text);
            message = body.error?.message || body.message || message;
        } catch (_error) {
            if (response.text) message = response.text;
        }
        throw new Error(message);
    }

    const contentType = response.headers["content-type"] || response.headers["Content-Type"] || "";
    if (contentType.includes("application/json")) {
        const body = JSON.parse(response.text);
        if (typeof body.text !== "string") {
            throw new Error("The transcription endpoint returned JSON without a text field.");
        }
        return body.text.trim();
    }
    return response.text.trim();
}

class VoiceRecorderPlugin extends Plugin {
    async onload() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
        this.recording = null;
        this.addRibbonIcon("mic", "Record and transcribe voice", () => this.toggleRecording());
        this.addCommand({
            id: "toggle-voice-recording",
            name: "Start/stop voice recording",
            callback: () => this.toggleRecording()
        });
        this.addSettingTab(new RecorderSettingTab(this.app, this));
    }

    onunload() {
        this.abortRecording();
        this.removeIndicator();
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }

    async toggleRecording() {
        if (this.recording) {
            this.stopRecording("Stopped");
            return;
        }
        await this.startRecording();
    }

    async startRecording() {
        const markdownView = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!markdownView) {
            new Notice("Open a Markdown note before recording.");
            return;
        }
        if (!this.settings.apiUrl.trim()) {
            new Notice("Set a transcription API endpoint in Voice Recorder settings.");
            return;
        }
        if (this.settings.apiUrl.includes("api.openai.com") && !this.settings.apiKey.trim()) {
            new Notice("Add an OpenAI API key or configure your own transcription proxy.");
            return;
        }

        let stream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
            });
        } catch (error) {
            new Notice(`Microphone access failed: ${error.message}`);
            return;
        }

        const mimeType = this.chooseMimeType();
        let mediaRecorder;
        try {
            mediaRecorder = mimeType
                ? new MediaRecorder(stream, { mimeType })
                : new MediaRecorder(stream);
        } catch (error) {
            stream.getTracks().forEach((track) => track.stop());
            new Notice(`Cannot start recorder: ${error.message}`);
            return;
        }

        const chunks = [];
        const state = {
            stream,
            mediaRecorder,
            chunks,
            editor: markdownView.editor,
            startedAt: Date.now(),
            heardSpeech: false,
            lastSpeechAt: 0,
            audioContext: null,
            analyser: null,
            analyserData: null,
            animationFrame: null,
            timer: null,
            stoppingReason: ""
        };
        this.recording = state;

        mediaRecorder.addEventListener("dataavailable", (event) => {
            if (event.data.size > 0) chunks.push(event.data);
        });
        mediaRecorder.addEventListener("stop", () => this.processStoppedRecording(state));
        mediaRecorder.start();

        this.showIndicator();
        this.updateIndicatorTime();
        state.timer = window.setInterval(() => this.updateIndicatorTime(), 1000);
        if (this.settings.autoStop) {
            this.startSilenceDetection(state);
        }
    }

    chooseMimeType() {
        const preferredTypes = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
        return preferredTypes.find((type) => MediaRecorder.isTypeSupported(type)) || "";
    }

    startSilenceDetection(state) {
        try {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            state.audioContext = new AudioContextClass();
            const source = state.audioContext.createMediaStreamSource(state.stream);
            state.analyser = state.audioContext.createAnalyser();
            state.analyser.fftSize = 1024;
            state.analyserData = new Uint8Array(state.analyser.fftSize);
            source.connect(state.analyser);
            this.monitorSilence(state);
        } catch (_error) {
            new Notice("Silence auto-stop is unavailable; stop recording manually.");
        }
    }

    monitorSilence(state) {
        if (this.recording !== state || state.mediaRecorder.state !== "recording") return;

        state.analyser.getByteTimeDomainData(state.analyserData);
        let squared = 0;
        for (const sample of state.analyserData) {
            const normalized = (sample - 128) / 128;
            squared += normalized * normalized;
        }
        const level = Math.sqrt(squared / state.analyserData.length);
        const now = Date.now();

        if (level >= this.settings.silenceThreshold) {
            state.heardSpeech = true;
            state.lastSpeechAt = now;
        } else if (
            state.heardSpeech &&
            now - state.lastSpeechAt >= this.settings.silenceSeconds * 1000
        ) {
            this.stopRecording("Stopped after silence");
            return;
        }

        state.animationFrame = window.requestAnimationFrame(() => this.monitorSilence(state));
    }

    stopRecording(reason) {
        const state = this.recording;
        if (!state || state.mediaRecorder.state === "inactive") return;
        state.stoppingReason = reason;
        state.mediaRecorder.stop();
        this.stopMediaResources(state);
        this.setIndicatorProcessing();
    }

    abortRecording() {
        const state = this.recording;
        if (!state) return;
        if (state.mediaRecorder.state !== "inactive") state.mediaRecorder.stop();
        this.stopMediaResources(state);
        this.recording = null;
    }

    stopMediaResources(state) {
        if (state.timer) window.clearInterval(state.timer);
        if (state.animationFrame) window.cancelAnimationFrame(state.animationFrame);
        state.stream.getTracks().forEach((track) => track.stop());
        if (state.audioContext) state.audioContext.close();
    }

    async processStoppedRecording(state) {
        if (this.recording !== state) return;

        const audioBlob = new Blob(state.chunks, {
            type: state.mediaRecorder.mimeType || "audio/webm"
        });
        try {
            if (!audioBlob.size) throw new Error("No audio was recorded.");
            const transcript = await transcribeAudioWithRequestUrl(audioBlob, this.settings);
            if (!transcript) throw new Error("The transcription is empty.");
            state.editor.replaceSelection(transcript);
            new Notice(state.stoppingReason === "Stopped after silence"
                ? "Transcription inserted after silence."
                : "Transcription inserted.");
        } catch (error) {
            new Notice(`Transcription failed: ${error.message}`, 8000);
        } finally {
            if (this.recording === state) this.recording = null;
            this.removeIndicator();
        }
    }

    showIndicator() {
        this.removeIndicator();
        this.indicator = document.body.createDiv({ cls: "voice-recorder-indicator" });
        this.indicatorDot = this.indicator.createSpan({ cls: "voice-recorder-dot" });
        this.indicatorLabel = this.indicator.createSpan({ cls: "voice-recorder-label" });
        const stopButton = this.indicator.createEl("button", {
            cls: "voice-recorder-stop",
            text: "Stop"
        });
        stopButton.addEventListener("click", () => this.stopRecording("Stopped"));
    }

    updateIndicatorTime() {
        if (!this.recording || !this.indicatorLabel) return;
        const elapsed = Math.floor((Date.now() - this.recording.startedAt) / 1000);
        const minutes = String(Math.floor(elapsed / 60)).padStart(2, "0");
        const seconds = String(elapsed % 60).padStart(2, "0");
        this.indicatorLabel.setText(`REC ${minutes}:${seconds}`);
    }

    setIndicatorProcessing() {
        if (!this.indicator || !this.indicatorLabel) return;
        this.indicator.classList.add("is-processing");
        this.indicatorLabel.setText("Transcribing...");
        const button = this.indicator.querySelector("button");
        if (button) button.disabled = true;
    }

    removeIndicator() {
        if (this.indicator) this.indicator.remove();
        this.indicator = null;
        this.indicatorLabel = null;
        this.indicatorDot = null;
    }
}

class RecorderSettingTab extends PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display() {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.createEl("h2", { text: "Voice Recorder Transcription" });
        containerEl.createEl("p", {
            cls: "setting-item-description",
            text: "For personal testing you can call OpenAI directly. This stores your key in local Obsidian plugin data. For a website or shared plugin, use your own backend endpoint instead."
        });

        this.addTextSetting("Transcription endpoint", "OpenAI endpoint or a compatible backend URL.", "apiUrl");
        this.addPasswordSetting();
        this.addTextSetting("Model", "For lower cost use gpt-4o-mini-transcribe.", "model");
        this.addTextSetting("Language", "Optional ISO-639-1 language hint, for example ru or en.", "language");
        this.addTextAreaSetting();

        new Setting(containerEl)
            .setName("Stop after silence")
            .setDesc("Automatically send audio for transcription once speech has stopped.")
            .addToggle((toggle) => toggle
                .setValue(this.plugin.settings.autoStop)
                .onChange(async (value) => {
                    this.plugin.settings.autoStop = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName("Silence duration (seconds)")
            .setDesc("How long to wait after speech before auto-stop.")
            .addText((text) => text
                .setValue(String(this.plugin.settings.silenceSeconds))
                .onChange(async (value) => {
                    const parsed = Number(value);
                    if (Number.isFinite(parsed) && parsed >= 1) {
                        this.plugin.settings.silenceSeconds = parsed;
                        await this.plugin.saveSettings();
                    }
                }));
    }

    addTextSetting(name, description, key) {
        new Setting(this.containerEl)
            .setName(name)
            .setDesc(description)
            .addText((text) => text
                .setPlaceholder(DEFAULT_SETTINGS[key])
                .setValue(this.plugin.settings[key])
                .onChange(async (value) => {
                    this.plugin.settings[key] = value.trim();
                    await this.plugin.saveSettings();
                }));
    }

    addPasswordSetting() {
        new Setting(this.containerEl)
            .setName("API key")
            .setDesc("Only needed for direct OpenAI calls. Leave empty when your backend handles authentication.")
            .addText((text) => {
                text.inputEl.type = "password";
                text.setPlaceholder("sk-...");
                text.setValue(this.plugin.settings.apiKey);
                text.onChange(async (value) => {
                    this.plugin.settings.apiKey = value.trim();
                    await this.plugin.saveSettings();
                });
            });
    }

    addTextAreaSetting() {
        new Setting(this.containerEl)
            .setName("Transcription prompt")
            .setDesc("A short vocabulary/style hint sent with the audio.")
            .addTextArea((text) => text
                .setValue(this.plugin.settings.prompt)
                .onChange(async (value) => {
                    this.plugin.settings.prompt = value;
                    await this.plugin.saveSettings();
                }));
    }
}

module.exports = VoiceRecorderPlugin;
