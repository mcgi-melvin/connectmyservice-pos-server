/**
 * Runs every migration in order, for a brand-new database made from install/tables.sql.
 * Each migration is safe to run again, so this is also fine on a database that is partly up to date.
 *
 * Usage (from the server folder):  node install/migrate-all.js
 * In Docker:                        docker compose exec server node install/migrate-all.js
 */
const path = require('path')
const {execFileSync} = require('child_process')

const steps = ['migrate-shops.js', ...Array.from({ length: 18 }, (_, i) => `migrate-phase${i + 2}.js`)]

for( const file of steps ) {
    console.log(`\n== ${file}`)
    execFileSync(process.execPath, [path.join(__dirname, file)], { stdio: 'inherit', cwd: path.join(__dirname, '..') })
}
console.log('\nAll migrations done')
