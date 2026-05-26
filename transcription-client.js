"use strict";

function createTranscriptionForm(audioBlob, settings) {
    const extension = audioBlob.type.includes("ogg") ? "ogg" : "webm";
    const form = new FormData();
    form.append("file", audioBlob, `recording.${extension}`);
    form.append("model", settings.model);
    form.append("response_format", "text");

    if (settings.language.trim()) {
        form.append("language", settings.language.trim());
    }
    if (settings.prompt.trim()) {
        form.append("prompt", settings.prompt.trim());
    }

    return form;
}

function encode(value) {
    return new TextEncoder().encode(value);
}

function concatenate(chunks) {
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
        chunks.push(encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    chunks.push(encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.${extension}"\r\n` +
        `Content-Type: ${audioBlob.type || "audio/webm"}\r\n\r\n`
    ));
    chunks.push(new Uint8Array(await audioBlob.arrayBuffer()));
    chunks.push(encode(`\r\n--${boundary}--\r\n`));

    return {
        body: concatenate(chunks),
        contentType: `multipart/form-data; boundary=${boundary}`
    };
}

async function readError(response) {
    let message = `${response.status} ${response.statusText}`.trim();
    try {
        const body = await response.json();
        message = body.error?.message || body.message || message;
    } catch (_error) {
        // Keep the HTTP fallback when the endpoint does not return JSON.
    }
    return message;
}

/**
 * Multipart transcription client shared by the Obsidian plugin and future backends.
 * A custom endpoint may return plain text or a JSON object with a `text` field.
 */
async function transcribeAudio(audioBlob, settings, fetchImplementation = fetch) {
    const headers = {};
    if (settings.apiKey.trim()) {
        headers.Authorization = `Bearer ${settings.apiKey.trim()}`;
    }

    const response = await fetchImplementation(settings.apiUrl.trim(), {
        method: "POST",
        headers,
        body: createTranscriptionForm(audioBlob, settings)
    });

    if (!response.ok) {
        throw new Error(await readError(response));
    }

    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
        const body = await response.json();
        if (typeof body.text !== "string") {
            throw new Error("The transcription endpoint returned JSON without a text field.");
        }
        return body.text.trim();
    }

    return (await response.text()).trim();
}

async function transcribeAudioWithRequestUrl(audioBlob, settings, requestUrl) {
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

module.exports = {
    transcribeAudio,
    transcribeAudioWithRequestUrl,
    createTranscriptionForm,
    createMultipartBody
};
