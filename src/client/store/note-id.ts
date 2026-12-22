const NOTE_ID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
export function newLocalEntityId(): string {
    let timestamp = '';
    let value = Date.now();
    for (let index = 0; index < 10; index++) {
        timestamp = NOTE_ID_ALPHABET[value % 32] + timestamp;
        value = Math.floor(value / 32);
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    let random = '';
    for (const byte of bytes)
        random += NOTE_ID_ALPHABET[byte & 31];
    return timestamp + random;
}
