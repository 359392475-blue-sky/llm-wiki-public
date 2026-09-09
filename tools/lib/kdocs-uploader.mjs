/**
 * tools/lib/kdocs-uploader.mjs — KDocs 团队空间上传适配（ADR-024）
 *
 * 抽象 KDocs 团队空间上传接口。v0 用 mock 实现先把 asset-pipeline 流程跑通，
 * 真接口待维护者从示例团队技术拿到答复（询问话术见 docs/asks/kdocs-team-upload.md）。
 *
 * 三种调用模式：
 *   - mode: 'mock'  → 写本地 tenant/<id>/raw/assets/{date}-mock/<file>，返回 local:// 伪 URL
 *   - mode: 'real'  → 真调 KDocs REST API（commit E 实施）
 *   - mode: 'dry'   → 只算路径不写文件（self-test 用）
 *
 * Public API:
 *   class KdocsTeamUploader
 *     constructor({ teamId, accessToken, mode, tenantAbs })
 *     upload({ buffer, filename, contentType, sha256 }) → { ok, url, mode, ... }
 */

import fs from 'node:fs'
import path from 'node:path'

export class KdocsTeamUploader {
  constructor({ teamId = '', accessToken = '', mode = 'mock', tenantAbs } = {}) {
    if (!tenantAbs) throw new Error('KdocsTeamUploader: tenantAbs is required')
    if (!['mock', 'real', 'dry'].includes(mode)) {
      throw new Error(`KdocsTeamUploader: unknown mode "${mode}", expected mock | real | dry`)
    }
    this.teamId = teamId
    this.accessToken = accessToken
    this.mode = mode
    this.tenantAbs = tenantAbs
  }

  async upload({ buffer, filename, contentType = 'application/octet-stream', sha256 }) {
    if (!buffer) throw new Error('KdocsTeamUploader.upload: buffer is required')
    if (!sha256) throw new Error('KdocsTeamUploader.upload: sha256 is required')
    if (!filename) filename = `${sha256.slice(0, 12)}.bin`

    if (this.mode === 'dry') return this._dryUpload({ filename, sha256, contentType, byteLength: buffer.length })
    if (this.mode === 'mock') return this._mockUpload({ buffer, filename, sha256, contentType })
    return this._realUpload({ buffer, filename, contentType, sha256 })
  }

  _dryUpload({ filename, sha256, contentType, byteLength }) {
    const today = new Date().toISOString().slice(0, 10)
    const url = `local://dry/${today}-mock/${sha256.slice(0, 12)}-${filename}`
    return { ok: true, url, mode: 'dry', filename, sha256, contentType, byteLength, written: false }
  }

  async _mockUpload({ buffer, filename, sha256, contentType }) {
    const today = new Date().toISOString().slice(0, 10)
    const dirRel = path.join('raw', 'assets', `${today}-mock`)
    const dirAbs = path.join(this.tenantAbs, dirRel)
    fs.mkdirSync(dirAbs, { recursive: true })

    // 文件名前缀加 sha256 短前缀避免不同图同名碰撞
    const safeName = `${sha256.slice(0, 12)}-${sanitizeFilename(filename)}`
    const fileAbs = path.join(dirAbs, safeName)
    if (!fs.existsSync(fileAbs)) {
      fs.writeFileSync(fileAbs, buffer)
    }

    const url = `local://${path.posix.join(dirRel.replace(/\\/g, '/'), safeName)}`
    return {
      ok: true,
      url,
      mode: 'mock',
      filename: safeName,
      sha256,
      contentType,
      byteLength: buffer.length,
      written: true,
      localPath: fileAbs,
    }
  }

  async _realUpload(_args) {
    throw new Error(
      'KdocsTeamUploader: real mode not implemented. ' +
        '等维护者从示例团队技术拿到答复（见 docs/asks/kdocs-team-upload.md），' +
        '然后实现 _realUpload 调真 REST API。',
    )
  }
}

function sanitizeFilename(name) {
  return String(name || 'asset.bin')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, '-')
    .slice(0, 80) || 'asset.bin'
}

// ---------- self-test (node tools/lib/kdocs-uploader.mjs --self-test) ----------

if (process.argv[1] && process.argv[1].endsWith('kdocs-uploader.mjs') && process.argv.includes('--self-test')) {
  const tmpDir = fs.mkdtempSync(path.join(process.cwd(), '.kdocs-uploader-test-'))
  try {
    const uploader = new KdocsTeamUploader({ mode: 'mock', tenantAbs: tmpDir })
    const buffer = Buffer.from('hello world', 'utf8')
    const sha256 = 'abcdef0123456789'
    const result = await uploader.upload({ buffer, filename: 'hello.txt', sha256, contentType: 'text/plain' })
    console.log('mock upload result:', result)

    const dry = new KdocsTeamUploader({ mode: 'dry', tenantAbs: tmpDir })
    const dryRes = await dry.upload({ buffer, filename: 'dry.txt', sha256, contentType: 'text/plain' })
    console.log('dry upload result:', dryRes)
    console.log('OK')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}
