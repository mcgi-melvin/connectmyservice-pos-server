/**
 * PM2 process file:  pm2 start ecosystem.config.js
 *
 * One instance on purpose: login rate limits, payment-check throttles and the 5-minute
 * order/payment sweep live in memory, so running several copies would weaken them.
 */
module.exports = {
    apps: [{
        name: 'alfabeth-api',
        script: 'app.js',
        instances: 1,
        exec_mode: 'fork',
        env: { NODE_ENV: 'production' },
        max_memory_restart: '400M',
        kill_timeout: 12000,
        time: true,
    }],
}
