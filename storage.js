'use strict';
// Armazenamento local da Fase 1: arquivo JSON em userData com gravação atômica
// (temp + rename). Interface get/set pensada para trocar por SQLite depois
// sem alterar quem consome (mesma assinatura de chave→valor).
const fs = require('fs');

class JsonStore {
  constructor(file) {
    this.file = file;
    this.data = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Formato de armazenamento inválido.');
      this.data = parsed;
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw new Error('Não foi possível ler o armazenamento local com segurança: ' + (err.message || err));
    }
  }
  get(key, fallback) {
    return Object.prototype.hasOwnProperty.call(this.data, key) ? this.data[key] : fallback;
  }
  set(key, value) {
    this.data[key] = value;
    this.flush();
  }
  flush() {
    // Um temporário exclusivo evita que duas gravações próximas disputem o
    // mesmo .tmp; antivírus/indexador do Windows também pode segurar o destino
    // por alguns milissegundos, então repetimos somente esses erros transitórios.
    fs.mkdirSync(require('path').dirname(this.file), { recursive: true });
    const tmp = this.file + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(16).slice(2) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    let lastErr;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmp, this.file);
        return;
      } catch (err) {
        lastErr = err;
        if (!err || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || attempt === 4) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1));
      }
    }
    try { fs.unlinkSync(tmp); } catch (_) { /* preserva o erro original */ }
    throw lastErr;
  }
}

module.exports = { JsonStore };
