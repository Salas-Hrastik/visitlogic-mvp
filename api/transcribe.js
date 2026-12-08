import { IncomingForm } from 'formidable';
import fs from 'fs';

export const config = {
    api: {
        bodyParser: false,
    },
};

// Konverzija ćirilice u latinicu — sprječava da Whisper vrati ćirilični tekst
// (Whisper ponekad auto-detektira srpski i transkribiraj ćirilicom)
function cyrillicToLatin(text) {
    const map = {
        'а':'a','б':'b','в':'v','г':'g','д':'d','ђ':'đ','е':'e','ж':'ž','з':'z',
        'и':'i','ј':'j','к':'k','л':'l','љ':'lj','м':'m','н':'n','њ':'nj',
        'о':'o','п':'p','р':'r','с':'s','т':'t','ћ':'ć','у':'u','ф':'f',
        'х':'h','ц':'c','ч':'č','џ':'dž','ш':'š','щ':'šč','ю':'ju','я':'ja',
        'ъ':'','ь':'','ы':'i','э':'e','ё':'jo',
        'А':'A','Б':'B','В':'V','Г':'G','Д':'D','Ђ':'Đ','Е':'E','Ж':'Ž','З':'Z',
        'И':'I','Ј':'J','К':'K','Л':'L','Љ':'Lj','М':'M','Н':'N','Њ':'Nj',
        'О':'O','П':'P','Р':'R','С':'S','Т':'T','Ћ':'Ć','У':'U','Ф':'F',
        'Х':'H','Ц':'C','Ч':'Č','Џ':'Dž','Ш':'Š','Щ':'Šč','Ю':'Ju','Я':'Ja',
        'Ъ':'','Ь':'','Ы':'I','Э':'E','Ё':'Jo'
    };
    // Zamijeni višeznačne kombinacije prije pojedinačnih znakova
    return text
        .replace(/Љ/g, 'Lj').replace(/Њ/g, 'Nj').replace(/Џ/g, 'Dž')
        .replace(/Щ/g, 'Šč').replace(/Ю/g, 'Ju').replace(/Я/g, 'Ja')
        .replace(/љ/g, 'lj').replace(/њ/g, 'nj').replace(/џ/g, 'dž')
        .replace(/щ/g, 'šč').replace(/ю/g, 'ju').replace(/я/g, 'ja')
        .replace(/[\u0400-\u04FF]/g, c => map[c] || c);
}

// Ekstenzija prema MIME tipu — Whisper po nazivu datoteke prepoznaje format
// (iPhone snima audio/mp4; pogrešna ekstenzija .webm zna srušiti prijepis).
function extFor(mime) {
    const m = (mime || '').toLowerCase();
    if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'mp4';
    if (m.includes('ogg')) return 'ogg';
    if (m.includes('wav')) return 'wav';
    if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
    return 'webm';
}

async function whisper(buffer, mime) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) return { status: 500, body: { error: "API ključ nije postavljen." } };

    const type = mime || 'audio/webm';
    const formData = new FormData();
    formData.append('file', new Blob([buffer], { type }), `audio.${extFor(type)}`);
    formData.append('model', 'whisper-1');
    // verbose_json vraća i detektirani jezik — ključno za multilingual odgovore
    formData.append('response_format', 'verbose_json');
    // Neutralni prompt — ne biastira prema HR da Whisper slobodno detektira EN/DE/IT/HR
    formData.append('prompt', 'Tourist chatbot for Valpovo, Croatia. Transcribe using Latin script only.');

    const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { "Authorization": `Bearer ${apiKey.trim()}` },
        body: formData
    });

    if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        return { status: response.status, body: { error: "Whisper greška", details: errData.error?.message } };
    }

    const data = await response.json();
    // Post-processing: konvertira svaki preostali ćirilični znak u latinicu
    const latinText = cyrillicToLatin(data.text || '');

    // Mapiraj Whisper jezik ("english", "german"...) → naš kod ('en','de','it','hr')
    const WHISPER_LANG_MAP = {
        'english':'en', 'german':'de', 'italian':'it', 'french':'fr',
        'spanish':'es', 'croatian':'hr', 'bosnian':'hr', 'serbian':'hr',
        'slovenian':'hr', 'hungarian':'hr'
    };
    const whisperLang = (data.language || '').toLowerCase();
    const detectedLang = WHISPER_LANG_MAP[whisperLang] || 'hr';

    return { status: 200, body: { text: latinText, lang: detectedLang } };
}

async function readRaw(req, limit) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
        size += c.length;
        if (size > limit) throw new Error('too-large');
        chunks.push(c);
    }
    return Buffer.concat(chunks);
}

export default async function handler(req, res) {
    if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

    // JSON tijelo { audio: base64, mime } — tako šalje voice.html (snimanje na iPhoneu
    // u Chromeu i drugim preglednicima bez Web Speecha).
    if ((req.headers['content-type'] || '').includes('application/json')) {
        try {
            let payload;
            try {
                payload = JSON.parse((await readRaw(req, 4 * 1024 * 1024)).toString('utf8'));
            } catch (e) {
                return res.status(e.message === 'too-large' ? 413 : 400).json({ error: "Neispravan zahtjev." });
            }
            const buffer = Buffer.from(String(payload.audio || ''), 'base64');
            if (!buffer.length) return res.status(400).json({ error: "Nedostaje audio datoteka." });
            const r = await whisper(buffer, payload.mime);
            return res.status(r.status).json(r.body);
        } catch (e) {
            console.error("Transcription Error:", e);
            return res.status(500).json({ error: "Sistemska pogreška", details: e.message });
        }
    }

    // multipart/form-data s poljem "file" (dosadašnji oblik)
    const form = new IncomingForm();

    form.parse(req, async (err, fields, files) => {
        if (err) {
            return res.status(500).json({ error: "Form error", details: err.message });
        }

        const audioFile = Array.isArray(files.file) ? files.file[0] : files.file;
        if (!audioFile) {
            return res.status(400).json({ error: "Nedostaje audio datoteka." });
        }

        try {
            const r = await whisper(fs.readFileSync(audioFile.filepath), audioFile.mimetype);
            return res.status(r.status).json(r.body);
        } catch (e) {
            console.error("Transcription Error:", e);
            return res.status(500).json({ error: "Sistemska pogreška", details: e.message });
        } finally {
            if (audioFile?.filepath) {
                try { fs.unlinkSync(audioFile.filepath); } catch (_) {}
            }
        }
    });
}
