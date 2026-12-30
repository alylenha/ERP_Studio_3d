# Filamenta — ERP de impressão 3D

Sistema de gestão (finanças, CRM, orçamentos, produção e estoque) que roda
inteiro em uma máquina local: um único processo **FastAPI + SQLite** serve a
API em `/api/*` e a interface React já compilada em `dist/client`.

- `src/client/` — interface React (layout e funções do sistema).
- `backend/app/` — API FastAPI, autenticação local e esquema SQLite.
- `run.py` — sobe o sistema (backend + interface buildada).
- `scripts/` — instalação, inicialização em segundo plano e backup.

A versão alternativa para Cloudflare (`src/worker/`) foi removida em 06/12/2026;
o ERP roda só localmente.

---

## Requisitos

| Uso | Precisa de |
| --- | --- |
| Rodar o sistema | Python 3.10+ |
| Gerar o build da interface | Node.js 20+ (npm) |
| Instalação como serviço no Windows | PowerShell como Administrador |
| Instalação como serviço no Linux | systemd + sudo |

---

## Início rápido (desenvolvimento)

```sh
# 1. Dependências da interface
npm install

# 2. Ambiente Python
python -m venv backend/.venv
backend/.venv/Scripts/python -m pip install -r backend/requirements.txt   # Windows
# backend/.venv/bin/python -m pip install -r backend/requirements.txt     # Linux/macOS

# 3. Backend + Vite juntos (recarrega ao editar)
npm run dev:all
```

Abra a URL mostrada pelo Vite. O Vite encaminha `/api` para o backend Python
na porta definida em `app.config.json`.

Comandos úteis:

```sh
npm run typecheck     # TypeScript (interface)
npm run build         # build de produção em dist/client
npm start             # sobe o sistema completo (backend + build)
python run.py --reload
```

---

## Colocar online no Railway

O `Dockerfile` e o `railway.json` levam o ERP para o Railway. Lá ele só sobe com
senha de pelo menos 14 caracteres e com um volume; no PC nada muda.

- **Variáveis do serviço:** `APP_AUTH_USER` e `APP_AUTH_PASSWORD`. `APP_DB` já aponta
  para `/data/app.db`, então o volume deve ser montado em `/data`.
- **Publicar:** dois cliques em `scripts/railway/PUBLICAR.bat`. Serve para a primeira vez
  e para versões novas (sem o assistente: `railway up` na raiz). O `.gitignore` e o
  `.dockerignore` deixam banco, `.env` e backups de fora.
- **Levar os dados do PC:** envie `app.db`, `secret.key`, `product-photos` e
  `product-files` para `/data/importar` e, por último, um arquivo `PRONTO`.
  Reinicie o serviço: os dados anteriores vão para `/data/backups/pre-importacao-<data>`.
- **Backup:** `https://<endereço>/api/backup/download` baixa banco, fotos e anexos.
  O `secret.key` não vai junto; guarde a cópia do PC.

Use um só banco oficial. Lançar no PC e na nuvem cria dois históricos diferentes.

---

## Colocar online na máquina local

O modo "online" é o mesmo processo de produção servindo a interface buildada,
escutando em `0.0.0.0` para responder na rede local.

### Windows (recomendado)

Em um PowerShell **como Administrador**, na raiz do projeto:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1
```

O instalador:

1. cria/atualiza `backend/.venv` e instala as dependências Python;
2. roda `npm install` e `npm run build` (se o build ainda não existir);
3. cria o `.env` com host, porta e uma **senha de acesso** aleatória;
4. libera a porta no firewall (perfis Privado e Domínio);
5. registra a tarefa **Filamenta ERP**, que inicia com o Windows e reinicia
   sozinha em caso de falha;
6. registra a tarefa **Filamenta ERP - Backup**, diária às 03:00;
7. inicia o servidor e mostra os endereços e a senha.

Opções: `-Port 8080`, `-NoPassword`, `-NoFirewall`, `-NoAutostart`,
`-SkipBuild`, `-PreventSleep`. Exemplo:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Port 8080 -PreventSleep
```

Gerenciar o serviço:

```powershell
Stop-ScheduledTask  -TaskName 'Filamenta ERP'
Start-ScheduledTask -TaskName 'Filamenta ERP'
Get-Content .\logs\server.log -Tail 50 -Wait -Encoding UTF8
Get-Content .\logs\server.err.log -Tail 50 -Encoding UTF8
```

Desinstalar (mantém banco, backups e `.env`):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\uninstall-windows.ps1
```

### Linux

```sh
sudo bash deploy/install-linux.sh 5001
```

O script prepara o venv, gera o build, cria o `.env`, instala o serviço
`filamenta` (systemd), habilita na inicialização e libera a porta no `ufw`.
Ajuste usuário/caminho em `deploy/filamenta.service` se necessário.

```sh
systemctl status filamenta
journalctl -u filamenta -f
```

### Sem instalar serviço

```sh
npm run build
python run.py            # ou: start.bat (Windows)
```

O terminal mostra os endereços locais e da rede. Encerrar com `Ctrl+C` para
o servidor.

### Reiniciar e parar

`start.bat` (e `python run.py`) **encerra sozinho o servidor antigo** que
estiver na mesma porta antes de subir o novo — não é preciso fechar a janela
anterior, e não aparece mais o erro "porta já está em uso".

```sh
python run.py --stop            # só encerra o servidor que está na porta
python run.py --stop --force    # encerra qualquer processo que esteja na porta
python run.py --no-stop         # sobe sem mexer no que já está rodando
```

Por segurança, só processos **Python** são encerrados automaticamente: se a
porta estiver ocupada por outro programa, o script avisa e não mexe nele
(use `--force` se tiver certeza). Se o servidor tiver sido iniciado pela tarefa
agendada (usuário `SYSTEM`), rode o comando em um PowerShell como
Administrador para poder encerrá-lo.

---

## Acesso e segurança

- **Nesta máquina:** `http://127.0.0.1:5001`
- **Na rede local:** `http://<IP-da-máquina>:5001`

A porta é liberada apenas nos perfis **Privado/Domínio** do firewall. Se o
Windows classificar a rede como "Pública", o acesso externo continuará
bloqueado — mude o perfil da rede para Privado.

O app não tem tela de login. Para acesso por outras máquinas, o instalador
define `APP_AUTH_PASSWORD` no `.env` e o servidor exige **HTTP Basic** em
todas as rotas (exceto `/api/health`). O navegador mostra a caixa de
autenticação; usuário padrão `filamenta`.

> HTTP Basic protege contra acesso casual na rede, mas não criptografa o
> tráfego. Para expor na internet, use um túnel/reverse proxy com HTTPS
> (Cloudflare Tunnel, Caddy, Nginx) e mantenha a senha ativa.

Se quiser voltar ao comportamento original (somente esta máquina, sem senha):

```env
APP_HOST=127.0.0.1
APP_AUTH_PASSWORD=
```

---

## Configuração (`.env`)

Copie `.env.example` para `.env` ou deixe o instalador criar. Variáveis do
ambiente do sistema têm prioridade sobre o arquivo.

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `APP_HOST` | `0.0.0.0` | endereço de escuta (`127.0.0.1` = só local) |
| `APP_PORT` | `5001` | porta HTTP |
| `APP_DB` | `backend/data/app.db` | caminho do SQLite (relativo à raiz) |
| `APP_AUTH_USER` | `filamenta` | usuário do HTTP Basic |
| `APP_AUTH_PASSWORD` | vazio | senha do HTTP Basic (vazio = sem senha) |
| `APP_USER_ID` | `local` | identidade usada internamente (`owner_sub`) |
| `APP_USER_NAME` | `Dono local` | nome exibido no app |
| `APP_USER_EMAIL` | vazio | e-mail exibido no app |
| `APP_LOG_LEVEL` | `info` | nível de log do uvicorn |

Host/porta também aparecem em `app.config.json`; o `.env` sobrescreve.

---

## Dados, backup e restauração

- Banco: `backend/data/app.db` (SQLite em modo WAL).
- Backups: `backend/data/backups/` (14 cópias por padrão).
- Fotos dos produtos: `backend/data/product-photos/` (fora do Git). O backup
  mantém um espelho em `backups/product-photos/`: copia só as fotos novas e
  nunca apaga, então qualquer cópia antiga do banco acha suas fotos.

Backup manual (seguro com o servidor rodando):

```sh
python scripts/backup.py --keep 30
```

Restaurar: pare o servidor, substitua `backend/data/app.db` pelo arquivo de
backup (apague também `app.db-wal` e `app.db-shm`, se existirem), copie
`backups/product-photos/` para `backend/data/product-photos/` e inicie de
novo.

O backup automático do Windows roda diariamente às 03:00. No Linux, agende
com `cron` se desejar:

```cron
0 3 * * * cd /opt/filamenta && ./backend/.venv/bin/python scripts/backup.py --keep 14
```

---

## Atualizar o sistema

```sh
npm install
npm run build
backend/.venv/Scripts/python -m pip install -r backend/requirements.txt
```

Depois reinicie o serviço:

```powershell
Restart-ScheduledTask -TaskName 'Filamenta ERP'   # Windows
```

```sh
sudo systemctl restart filamenta                  # Linux
```

O esquema do banco é criado/atualizado automaticamente na inicialização
(`backend/app/schema.sql` + migrações em `backend/app/db.py`); bancos
existentes mantêm os dados.

---

## Diagnóstico

| Sintoma | O que verificar |
| --- | --- |
| Interface não abre | `dist/client/index.html` existe? Rode `npm run build`. |
| API responde, interface em branco | log do servidor (`logs/server.log`) e console do navegador. |
| Outra máquina não acessa | firewall (perfil Privado), IP correto, `APP_HOST=0.0.0.0`. |
| "porta já está em uso" | o encerramento automático só mata processos Python; se for outro programa, use `--force` ou `--port`. |
| Esqueceu a senha | veja `APP_AUTH_PASSWORD` no `.env`. |
| Erro de banco | `python scripts/backup.py` e confira o log. |

Verificação rápida de saúde:

```sh
curl http://127.0.0.1:5001/api/health     # {"ok":true}
```

---

## Testes

```sh
backend/.venv/Scripts/python -m pytest backend/tests   # API Python
npm run typecheck                                      # TypeScript
```
