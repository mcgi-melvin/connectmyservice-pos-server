/**
 * Database backup: writes a compressed dump to BACKUP_DIR and deletes dumps older than BACKUP_KEEP_DAYS.
 * Run it once a day (cron on Linux, Task Scheduler on Windows). See DEPLOY.md.
 *
 * Usage (from the server folder):  node scripts/backup-db.js
 * Settings (.env): BACKUP_DIR (default ./backups), BACKUP_KEEP_DAYS (default 14),
 *                  MYSQLDUMP_PATH (default "mysqldump", i.e. found on PATH)
 */
require('dotenv').config()

const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const {spawn} = require('child_process')

const dir = path.resolve(process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups'))
const keepDays = Math.max(1, Number(process.env.BACKUP_KEEP_DAYS) || 14)
const dumpBin = process.env.MYSQLDUMP_PATH || 'mysqldump'
const db = process.env.DB_NAME

const stamp = () => {
    const d = new Date(), p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

const main = async () => {
    if( !db ) throw new Error('DB_NAME is not set')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${db}-${stamp()}.sql.gz`)
    const partial = `${file}.part`

    await new Promise((resolve, reject) => {
        // Password goes through the environment, so it never shows up in the process list
        const dump = spawn(dumpBin, ['-h', process.env.DB_HOST || 'localhost', '-u', process.env.DB_USER, '--single-transaction', '--routines', '--no-tablespaces', db], {
            env: { ...process.env, MYSQL_PWD: process.env.DB_PASS || '' },
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        let errors = ''
        dump.stderr.on('data', (chunk) => { errors += chunk })
        const out = fs.createWriteStream(partial)
        dump.stdout.pipe(zlib.createGzip()).pipe(out)
        dump.on('error', reject)
        let code = null, closed = false
        const done = () => {
            if( code === null || !closed ) return
            if( code !== 0 ) return reject(new Error(`mysqldump failed (exit ${code}): ${errors.trim()}`))
            resolve()
        }
        dump.on('close', (c) => { code = c; done() })
        out.on('close', () => { closed = true; done() })
    })

    // Only a complete dump gets the real name, so a failed run never looks like a good backup
    fs.renameSync(partial, file)
    console.log(`Backup written: ${file} (${(fs.statSync(file).size / 1024).toFixed(0)} KB)`)

    const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000
    for( const name of fs.readdirSync(dir) ) {
        if( !name.startsWith(`${db}-`) || !name.endsWith('.sql.gz') ) continue
        const full = path.join(dir, name)
        if( fs.statSync(full).mtimeMs < cutoff ) {
            fs.unlinkSync(full)
            console.log(`Deleted old backup: ${name}`)
        }
    }
}

main().catch((e) => {
    try { fs.readdirSync(dir).filter(n => n.endsWith('.part')).forEach(n => fs.unlinkSync(path.join(dir, n))) } catch {}
    console.error(e.message)
    process.exit(1)
})
