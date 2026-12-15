/**
 * Pix "copia e cola" (BR Code estático, padrão EMV do Banco Central) — v1.34.
 * Sem valor: o cliente digita o valor (sinal ou total) no app do banco.
 */
const field = (id: string, v: string) => `${id}${String(v.length).padStart(2, '0')}${v}`;
const plain = (s: string, max: number) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 ]/g, '').trim().toUpperCase().slice(0, max);

export function crc16(s: string): string {
  let crc = 0xffff;
  for (let i = 0; i < s.length; i++) {
    crc ^= s.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/** Chave como o banco espera: telefone com +55, CPF/CNPJ só números; e-mail e aleatória como estão. */
export function normalizePixKey(key: string): string {
  const k = key.trim();
  if (k.includes('@') || /^[0-9a-f]{8}-/i.test(k)) return k;
  const digits = k.replace(/\D/g, '');
  if (k.startsWith('+')) return `+${digits}`;
  if (/^\(?\d{2}\)?\s?9?\d{4}-?\d{4}$/.test(k) && !/^\d{11}$/.test(k)) return `+55${digits}`;
  return digits.length === 11 || digits.length === 14 ? digits : k;
}

export function pixPayload(input: { key: string; name: string; city: string; amount?: string | null; txid?: string }): string {
  const key = normalizePixKey(input.key);
  const mai = field('00', 'br.gov.bcb.pix') + field('01', key);
  const body = field('00', '01') + field('26', mai) + field('52', '0000') + field('53', '986')
    + (input.amount ? field('54', input.amount) : '') + field('58', 'BR')
    + field('59', plain(input.name, 25) || 'IDEIA CUBICA') + field('60', plain(input.city, 15) || 'BRASIL')
    + field('62', field('05', (input.txid ?? '***').replace(/[^A-Za-z0-9]/g, '').slice(0, 25) || '***'));
  const withCrc = `${body}6304`;
  return withCrc + crc16(withCrc);
}
