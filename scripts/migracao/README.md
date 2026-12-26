# Migração e backup completo do ERP PatoBoia

Estes scripts levam o ERP inteiro (aplicação + banco + configurações) para
outra máquina, ou guardam um retrato completo dele para recuperação.

| Arquivo | Para que serve |
| --- | --- |
| `exportar_tudo.py` | Gera o pacote de migração (pasta datada + `.zip`). |
| `EXPORTAR.bat` | Atalho: roda o exportador com dois cliques. |
| `restaurar_tudo.py` | Instala o pacote em outra pasta/máquina e confere tudo. |
| `INSTALAR.bat` | Atalho de auto-instalação que vai **dentro** do pacote. |

Os scripts usam só a biblioteca padrão do Python 3.10+ e **não alteram** o
projeto de origem: apenas leem os arquivos e escrevem no destino.

> ⚠️ **O pacote contém segredos**: `.env` (senha de acesso do ERP),
> `backend/data/secret.key` (chave que decifra chaves de API guardadas no
> banco) e a sessão do WhatsApp do OpenWA. Guarde em local seguro (pendrive
> seu, nuvem privada) e **nunca** coloque no Git. Por padrão o pacote é
> gerado em `backend/data/backups/migracao/`, que o `.gitignore` já ignora.

---

## O que vai no pacote

```
ERP-PatoBoia-migracao-AAAAMMDD-HHMMSS/
├── INSTALAR.bat          ← dois cliques na máquina nova
├── restaurar_tudo.py
├── README.md             ← este guia
├── LEIA-ME.txt
├── manifesto.json        ← versões, tabelas, contagens e SHA-256 de cada arquivo
└── arquivos/             ← espelho da pasta do ERP
    ├── run.py, start.bat, app.config.json, ERP PatoBoia.exe
    ├── backend/app/…, backend/requirements.txt
    ├── backend/data/app.db          (cópia consistente via API de backup do SQLite)
    ├── backend/data/secret.key
    ├── backend/data/product-photos/ e product-files/ (se existirem)
    ├── dist/client/…                (interface já compilada: não precisa de Node)
    ├── src/, scripts/, tests/, package.json …
    ├── .env
    └── openwa/.env, openwa/data/…   (só os dados; o código do OpenWA é reinstalado)
```

Ficam **de fora**: `.git`, `node_modules`, `backend/.venv`, `__pycache__`,
`logs/`, `backend/data/backups/` e `tmp-*` (backups antigos), arquivos `.bak`,
o código do OpenWA, `graphify-out/` e prints de tela soltos na raiz.

---

## 1. Gerar o pacote (máquina atual)

Na pasta `C:\ERP_patoboiaFinan`, dê dois cliques em
`scripts\migracao\EXPORTAR.bat`, ou no terminal:

```bat
cd /d C:\ERP_patoboiaFinan
python scripts\migracao\exportar_tudo.py
```

Pode rodar **com o ERP ligado**: a API de backup do SQLite copia um retrato
consistente do banco (inclui o que está no WAL). Se a cópia direta falhar
(ex.: "disk I/O error" em pasta de rede), o script copia o banco para uma
pasta temporária e faz o backup de lá, sozinho.

Se usa o WhatsApp pelo OpenWA, **desligue o OpenWA antes** (painel → Encerrar)
para a sessão do navegador ser copiada fechada. Os caches do navegador da
sessão ficam de fora (o Chromium recria sozinho).

Opções:

| Opção | Efeito |
| --- | --- |
| `--out D:\pendrive` | grava o pacote em outra pasta |
| `--sem-zip` | gera só a pasta, sem o `.zip` |
| `--sem-segredos` | não inclui `.env`, `secret.key` nem OpenWA (chaves de API cifradas ficam ilegíveis) |
| `--sem-openwa` | não inclui a sessão do WhatsApp |
| `--sem-dist` | não inclui a interface compilada (a máquina nova vai precisar de Node para buildar) |

No fim aparecem o caminho da pasta, do `.zip` e um `.zip.sha256` para
conferir a cópia.

---

## 2. Levar para a máquina nova

Copie o `.zip` (ou a pasta) para a máquina nova, por pendrive ou rede local.
Descompacte com o Explorer (botão direito → **Extrair tudo**).

---

## 3. Pré-requisitos na máquina nova (Windows)

1. **Python 3.10 ou mais novo** — https://www.python.org/downloads/
   Na instalação, marque **"Add python.exe to PATH"**.
2. **Internet** na primeira instalação (para o `pip` baixar FastAPI e cia.).
3. *Opcional*: **Node.js 20+** só se o pacote foi gerado com `--sem-dist` ou
   se você for mexer na interface. Para o OpenWA: **Node 22.19+** e **Git**.

---

## 4. Instalar (auto-instalação)

Dentro da pasta extraída, dê dois cliques em **`INSTALAR.bat`**.
Ele pergunta a pasta de destino (padrão `C:\ERP_patoboiaFinan`) e:

1. confere o SHA-256 de todos os arquivos do pacote;
2. copia tudo para o destino e confere os hashes de novo;
3. abre o banco restaurado, roda `integrity_check` e compara tabelas e
   contagens de linhas com o manifesto;
4. cria `backend\.venv` e instala `backend\requirements.txt`.

Equivalente no terminal:

```bat
python restaurar_tudo.py --destino C:\ERP_patoboiaFinan --instalar-deps
```

Outras formas:

```bat
:: só conferir se o pacote está íntegro (não copia nada)
python restaurar_tudo.py --apenas-verificar

:: direto do .zip, sem extrair antes
python restaurar_tudo.py --pacote D:\ERP-PatoBoia-migracao-20261211-200000.zip --destino C:\ERP_patoboiaFinan

:: restaurar POR CIMA de um ERP existente (ex.: voltar um backup)
python restaurar_tudo.py --destino C:\ERP_patoboiaFinan --sobrescrever
```

**Segurança da restauração**: se o destino já tem um ERP, o script para e
pede `--sobrescrever`. Com ele, antes de copiar, cada arquivo que seria
substituído (inclusive o banco, via API de backup) é guardado em
`backend\data\backups\pre-restauracao-<data>\`. Nada é apagado.
**Pare o ERP antes de restaurar por cima** (painel *ERP PatoBoia* → Encerrar,
ou `python run.py --stop`).

---

## 5. Subir o ERP

**Rápido (janela aberta):**

```bat
cd /d C:\ERP_patoboiaFinan
start.bat
```

**Como serviço (inicia com o Windows, backup diário às 03:00)** — PowerShell
como Administrador:

```powershell
cd C:\ERP_patoboiaFinan
powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -SkipBuild
```

O instalador mantém o `.env` restaurado (mesma porta e mesma senha), libera o
firewall e cria as tarefas *Filamenta ERP* e *Filamenta ERP - Backup*.
Depois disso o `ERP PatoBoia.exe` (painel) funciona para Abrir/Fechar.

**OpenWA (WhatsApp), se usava:**

```powershell
powershell -ExecutionPolicy Bypass -File scripts\openwa\instalar-openwa.ps1
```

Ele baixa o código do OpenWA; o `.env` e a sessão (`openwa\data`) já vieram
no pacote, então em geral não precisa ler o QR Code de novo.

---

## 6. Conferir

1. Abra no navegador: `http://localhost:5001/api/health`
   (troque 5001 pela `APP_PORT` do `.env`). Deve aparecer `{"ok":true}`.
   Esse endereço não pede senha.
2. Abra `http://localhost:5001`, entre com o usuário/senha do `.env`
   (`APP_AUTH_USER` / `APP_AUTH_PASSWORD`) e confira alguns orçamentos,
   jobs e o estoque.
3. Se algo falhar, veja `logs\server.log` e `logs\server.err.log`.

---

## Problemas comuns

| Sintoma | O que fazer |
| --- | --- |
| `Python 3.10+ não encontrado` | Instale o Python marcando "Add to PATH" e abra um terminal novo. |
| `já existe um ERP em …` | Escolha outra pasta ou use `--sobrescrever` (guarda cópia antes). |
| `hash diferente` / `faltando` | O pacote corrompeu na cópia. Copie o `.zip` de novo e confira com o `.zip.sha256`. |
| `pip` falha | Sem internet ou proxy. Rode de novo com internet: `backend\.venv\Scripts\python -m pip install -r backend\requirements.txt`. |
| Chave da IA / token do WhatsApp "inválidos" | O pacote foi gerado com `--sem-segredos`. Copie `backend\data\secret.key` da máquina antiga. |
| Porta em uso | `python run.py --stop` ou troque `APP_PORT` no `.env`. |
