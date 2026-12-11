const path = require('path');

module.exports = {
  apps: [
    {
      name: 'senbo-bot',
      script: 'index.js',
      cwd: __dirname,

      // Auto-restart whenever a source file changes — edit and save,
      // or git pull, and PM2 picks it up on its own within ~1s.
      watch: ['index.js', 'src'],
      ignore_watch: ['node_modules', '.git', '.env', '*.log', 'data'],
      watch_delay: 1000,

      // Crash resilience
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s',

      env: {
        NODE_ENV: 'production',
      },
    },
    {
      // Selfbot that Go Lives videos for "jarvis, play ...". Separate process and
      // separate (throwaway) account, so a ban never touches senbo-bot.
      name: 'senbo-streamer',
      script: 'index.js',
      cwd: path.join(__dirname, 'streamer'),
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s',
      restart_delay: 5000,
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
