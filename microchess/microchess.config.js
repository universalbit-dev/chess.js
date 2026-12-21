const hasJsonBinKey = Boolean(process.env.JSONBIN_ACCESS_KEY && process.env.JSONBIN_BIN_ID);

module.exports = {
  apps: [
    {
      name: 'microchess-server',
      script: './https_server.js',
      cwd: __dirname,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 3000,
      kill_timeout: 5000,
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: 'production'
      }
    },
    {
      name: 'microchess-generator',
      script: './microchess.js',
      cwd: __dirname,
      autorestart: true,
      max_restarts: 20,
      restart_delay: 10000,
      kill_timeout: 5000,
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: 'production',
        MICROCHESS_JSONBIN_SYNC: hasJsonBinKey ? 'auto' : 'false'
      }
    },
    {
      name: 'microchess-cloud-uploader',
      script: './jsonbin_randomchess.js',
      cwd: __dirname,
      watch: false,
      // Prevent 200ms crash-loops when keyless; only autorestart if credentials exist
      autorestart: hasJsonBinKey,
      max_restarts: hasJsonBinKey ? 10 : 1,
      min_uptime: '30s',
      restart_delay: 30000,
      exp_backoff_restart_delay: 1000,
      kill_timeout: 5000,
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: 'production',
        JSONBIN_ACCESS_KEY: process.env.JSONBIN_ACCESS_KEY || '',
        JSONBIN_BIN_ID: process.env.JSONBIN_BIN_ID || ''
      }
    }
  ]
};
