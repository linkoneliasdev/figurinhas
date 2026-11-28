# Figurinhas

Bot de WhatsApp que transforma vídeo, GIF ou foto em **figurinha** — inclusive figurinha animada **com som**.
Tem também um **painel web** para conectar o número (QR code), criar a figurinha com prévia e enviar para um contato ou grupo.

> Usa um cliente **não oficial** do WhatsApp (Baileys). Prefira um número separado: abuso pode bloquear o número.

## Como funciona

1. O programa se conecta a um número de WhatsApp como "aparelho conectado" (igual ao WhatsApp Web).
2. Alguém manda para esse número uma mídia com um comando na legenda (ou responde a uma mídia com o comando).
3. O FFmpeg converte no próprio servidor (nada vai para serviços externos) e o bot devolve a figurinha.

| Comando | Faz |
|---|---|
| `!som` | Figurinha animada com som (vídeo, GIF ou link de TikTok/Instagram/YouTube) |
| `!fig` | Figurinha comum, sem som (foto, vídeo, GIF ou link) |
| `!ajuda` | Lista os comandos |

Extras: `!som inteiro` (não corta a imagem), `!som 0:42-0:47` (só esse trecho). Máximo de 10 s por figurinha.

**Painel web:** `http://SEU_SERVIDOR:3000` — mostra o QR, cria figurinhas e envia. Protegido por `WEB_PASSWORD`.

### Arquivos

| Caminho | O que é |
|---|---|
| `src/bot.ts` | Início: lê o `.env`, conecta no WhatsApp, recebe os comandos |
| `src/web.ts` + `web/index.html` | Painel web |
| `src/convert.ts`, `src/ffmpeg.ts` | Conversão com FFmpeg |
| `src/sound-sticker.ts` | Envio da figurinha com som |
| `src/link-download.ts` | Baixa vídeo de links |
| `ecosystem.config.cjs` | Configuração do PM2 (deixa o bot rodando sempre) |

## Requisitos

- **Node.js 22.12+** (o `.nvmrc` pede 22.14.0)
- **FFmpeg** com `libwebp`, `libopus` e `libx264` (no Ubuntu/Debian: `sudo apt install ffmpeg`)

## Rodar no computador

```bash
npm install
cp .env.example .env      # edite o nome da figurinha, senha do painel etc.
npm start
```

Escaneie o QR (terminal ou `http://localhost:3000`) no celular: **Configurações › Aparelhos conectados › Conectar um aparelho**.
Quando aparecer `Bot conectado.`, está pronto. A sessão fica salva na pasta `sessao/`.

## Subir online (servidor Linux / VPS)

Qualquer VPS Ubuntu simples serve (1 GB de RAM já roda).

```bash
# 1. Dependências
sudo apt update && sudo apt install -y ffmpeg git
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.bashrc && nvm install 22.14.0
npm install -g pm2

# 2. Código
git clone git@github.com:SEU_USUARIO/figurinhas.git
cd figurinhas
npm install
cp .env.example .env
nano .env                 # defina WEB_PASSWORD (obrigatório em servidor público!)

# 3. Ligar e manter ligado (reinicia sozinho se cair e após reboot)
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup   # rode o comando que o pm2 startup mostrar
```

Abra `http://IP_DO_SERVIDOR:3000`, entre com a senha (usuário qualquer, ex.: `admin`) e escaneie o QR.

Comandos úteis:

```bash
pm2 logs figurinhas       # ver o que está acontecendo
pm2 restart figurinhas    # depois de mudar o .env ou atualizar o código
git pull && npm install && pm2 restart figurinhas   # atualizar
```

Dicas:
- Libere a porta 3000 no firewall (`sudo ufw allow 3000`) ou, melhor, coloque um Nginx com HTTPS na frente.
- O `ecosystem.config.cjs` aponta para o Node do nvm (`~/.nvm/versions/node/v22.14.0`). Se instalar outra versão, ajuste o caminho.
- Rode **só uma cópia** do bot por sessão.

## Segurança — nunca publique

- `sessao/` — é o login da sua conta do WhatsApp.
- `.env` — senhas e configurações pessoais.

Os dois já estão no `.gitignore`.

## Créditos

Baseado em [whatsapp-figurinhas-com-som](https://github.com/coelhobugado/whatsapp-figurinhas-com-som) (licença MIT).
