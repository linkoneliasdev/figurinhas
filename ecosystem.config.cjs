// pm2: roda o bot + painel (porta 3000) com o Node 22 do nvm.
//   pm2 start ecosystem.config.cjs
const os = require('node:os');
module.exports = {
  apps: [{
    name: 'figurinhas',
    cwd: __dirname,
    script: 'src/bot.ts',
    interpreter: `${os.homedir()}/.nvm/versions/node/v22.14.0/bin/node`,
    node_args: '--env-file-if-exists=.env --import tsx',
    autorestart: true,
    restart_delay: 3000,
    kill_timeout: 20000,
  }],
};
