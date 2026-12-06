# Символ Спорта

Интернет-магазин спортивных наград. Интерфейс собран на React/Vite, API работает
на Node.js 22, данные хранятся в зашифрованной SQLite (SQLCipher). В production
Node.js слушает только `127.0.0.1:3000`, а nginx принимает публичный HTTP/HTTPS
трафик и проксирует его приложению. Фронтенд собирается на компьютере разработчика;
на сервер отправляется готовая папка `dist`.

## Содержание

- [Требования](#требования)
- [Локальный запуск](#локальный-запуск)
- [Подготовка Ubuntu 24.04](#подготовка-ubuntu-2404)
- [Первичная установка приложения](#первичная-установка-приложения)
- [Настройка секретов и systemd](#настройка-секретов-и-systemd)
- [Настройка nginx и HTTPS](#настройка-nginx-и-https)
- [Первый запуск и администратор](#первый-запуск-и-администратор)
- [Сборка и публикация фронтенда](#сборка-и-публикация-фронтенда)
- [Обновление серверного кода](#обновление-серверного-кода)
- [Резервное копирование и восстановление](#резервное-копирование-и-восстановление)
- [Безопасность и диагностика](#безопасность-и-диагностика)

## Требования

- Для локальной разработки: Windows PowerShell, Git, Node.js 22.x и npm.
- Сервер: Ubuntu 24.04, доменное имя с DNS-записью на IP сервера, SSH-доступ с
  ключом. Для VPS с 1 ГБ RAM рекомендуется настроить swap до установки Node.js и
  сборки нативной SQLite-библиотеки.
- Открытые входящие порты: SSH (обычно 22), HTTP (80) и HTTPS (443). Порт 3000
  наружу открывать не нужно.

## Локальный запуск

Из каталога `sport_symbol` в PowerShell:

```powershell
Copy-Item local.env.example local.env
```

Сгенерируйте новые секреты локально. Не используйте приведённые в примере
значения и не отправляйте реальные ключи в Git:

```powershell
node -e "const c=require('node:crypto'); console.log('SQLITE_ENCRYPTION_KEY='+c.randomBytes(32).toString('hex')); console.log('JWT_SECRET='+c.randomBytes(48).toString('base64url')); console.log('PAYMENT_ENCRYPTION_KEY='+c.randomBytes(32).toString('base64')); console.log('LOCAL_ADMIN_PASSWORD='+c.randomBytes(24).toString('base64url'))"
```

Перенесите сгенерированные значения в `local.env`, задайте свой
`LOCAL_ADMIN_EMAIL`, оставьте `LOCAL_DEV_ADMIN=true`, затем установите
зависимости и запустите приложение:

```powershell
npm ci
npm run start:local
```

Откройте `http://127.0.0.1:3000`. В режиме локальной разработки приложение
создаёт тестового администратора из `LOCAL_ADMIN_EMAIL` и
`LOCAL_ADMIN_PASSWORD` в `local.env`; этот режим запрещён в production.
Остановка — `Ctrl+C`.

`npm run build` собирает только фронтенд в `dist`. `npm start` запускает уже
собранное приложение и требует, чтобы переменные окружения были заданы процессу.
Для локального запуска с загрузкой `local.env` используйте `npm run start:local`.

## Подготовка Ubuntu 24.04

Команды этого раздела выполняются на сервере через SSH от пользователя с
`sudo`. Сначала настройте DNS A-запись домена (и `www`, если он будет
использоваться) на IPv4 сервера. Не создавайте AAAA-запись, если у сервера нет
рабочего IPv6.

### 1. Обновите Ubuntu и установите swap 2 ГБ

Swap занимает 2 ГБ из 15 ГБ постоянного диска; оставляйте место для обновлений,
журналов и резервных копий. Swap помогает пережить кратковременную нехватку RAM,
но он медленнее оперативной памяти.

```bash
sudo apt update
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-swap.conf
sudo sysctl --system
sudo apt full-upgrade -y
free -h
swapon --show
```

Если `fallocate` недоступен или файловая система не поддерживает его, создайте
файл через `sudo dd if=/dev/zero of=/swapfile bs=1M count=2048 status=progress`,
затем выполните `chmod`, `mkswap` и `swapon` из команд выше.

### 2. Установите Node.js 22, nginx и инструменты сборки

Нативный модуль SQLCipher должен быть установлен для Node.js на сервере. Swap
нужен до `npm ci`; компилятор требуется, если npm не найдёт подходящий бинарный
модуль.

```bash
sudo apt install -y ca-certificates curl gnupg nginx certbot python3-certbot-nginx build-essential python3
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node --version
npm --version
```

Убедитесь, что Node сообщает версию `v22.x`.

### 3. Настройте firewall и SSH

В панели провайдера оставьте разрешённым вход по SSH. На сервере:

```bash
sudo apt install -y ufw
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status
```

Не добавляйте правило для порта 3000. До включения firewall проверьте, что SSH
ключ уже работает и правило OpenSSH разрешено, иначе можно потерять доступ к
серверу.

## Первичная установка приложения

Ниже используются каталог `/opt/sport-symbol` и системный пользователь
`sport-symbol`. На локальном компьютере откройте PowerShell в каталоге
`sport_symbol`. Подставьте имя SSH-пользователя и IP сервера вместо
`ubuntu@SERVER_IP`.

### 1. Создайте системного пользователя и каталоги

```bash
sudo adduser --system --group --home /var/lib/sport-symbol --no-create-home sport-symbol
sudo install -d -o "$USER" -g sport-symbol -m 2775 /opt/sport-symbol
sudo install -d -o sport-symbol -g sport-symbol -m 700 /var/lib/sport-symbol
sudo install -d -o root -g root -m 700 /etc/sport-symbol
```

### 2. Передайте серверный код и первую сборку

Сначала соберите фронтенд локально:

```powershell
npm ci
npm run build
```

Затем из каталога `sport_symbol` скопируйте серверные файлы и `dist`:

```powershell
scp package.json package-lock.json server.js ubuntu@SERVER_IP:/opt/sport-symbol/
scp -r api server src\data dist ubuntu@SERVER_IP:/opt/sport-symbol/
```

Для следующих публикаций только папки `dist` используйте:

```powershell
.\scripts\deploy.ps1 -Target ubuntu@SERVER_IP
```

Скрипт локально пересобирает интерфейс, передаёт `dist` и перезапускает systemd
сервис. SSH-пользователь должен иметь право записи в `/opt/sport-symbol` и
выполнения `sudo systemctl restart sport-symbol`. Чтобы разрешить только
неинтерактивный перезапуск, создайте отдельное правило sudoers через
`sudo visudo`; не разрешайте этому пользователю произвольный `sudo`.

### 3. Установите production-зависимости

На сервере:

```bash
cd /opt/sport-symbol
npm ci --omit=dev
```

`npm ci --omit=dev` ставит только серверные production-зависимости; Vite и React
на сервере не нужны. При ошибках компиляции native-модуля проверьте, что swap
включён и установлены `build-essential` и `python3`.

## Настройка секретов и systemd

### 1. Создайте отдельные секреты для сервера

Генерируйте случайные значения на сервере; не вставляйте секреты в командную
строку, Git, README, тикеты или сообщения. Команда печатает значения, поэтому
не сохраняйте её вывод в общедоступном журнале:

```bash
openssl rand -hex 32
openssl rand -base64 48
openssl rand -base64 32
```

Используйте значения по порядку для `SQLITE_ENCRYPTION_KEY` (64 hex-символа),
`JWT_SECRET` и `PAYMENT_ENCRYPTION_KEY` (32 случайных байта в Base64). Для
каждого значения выполните отдельную генерацию. Ключ SQLite
невозможно восстановить: без него данные базы недоступны. `PAYMENT_ENCRYPTION_KEY`
должен оставаться прежним, чтобы расшифровывать уже сохранённые реквизиты
платежей.

### 2. Создайте файл окружения

```bash
sudo nano /etc/sport-symbol/app.env
```

Укажите свои значения:

```dotenv
NODE_ENV=production
PORT=3000
SQLITE_PATH=/var/lib/sport-symbol/sport-symbol.sqlite
SQLITE_ENCRYPTION_KEY=64_HEX_CHARACTERS_FROM_openssl_rand_hex_32
JWT_SECRET=YOUR_RANDOM_SECRET
PAYMENT_ENCRYPTION_KEY=YOUR_RANDOM_BASE64_KEY
RESEND_API_KEY=
EMAIL_FROM="Символ Спорта <noreply@example.com>"
CONTACT_EMAIL=hello@example.com
```

Администратор — аккаунт `simvol-sporta@yandex.ru`; при регистрации ему больше
не нужен отдельный код настройки, но адрес необходимо подтвердить по почте.
Для регистрации и сброса паролей настройте Resend и заполните `RESEND_API_KEY`
и подтверждённый `EMAIL_FROM`. Если почта не настроена, регистрация с
подтверждением, сброс пароля и контактные заявки не будут работать.
`CORS_ORIGINS` для обычной одно-доменной установки не требуется.

Защитите файл с секретами:

```bash
sudo chown root:root /etc/sport-symbol/app.env
sudo chmod 600 /etc/sport-symbol/app.env
```

### 3. Установите unit systemd

Из каталога проекта локально скопируйте unit:

```powershell
scp deploy/sport-symbol.service ubuntu@SERVER_IP:/tmp/sport-symbol.service
```

На сервере:

```bash
sudo install -o root -g root -m 644 /tmp/sport-symbol.service /etc/systemd/system/sport-symbol.service
sudo systemctl daemon-reload
sudo systemctl enable sport-symbol
```

Сервис работает от непривилегированного пользователя, не может изменять файлы
приложения и записывает только в `/var/lib/sport-symbol`. Порт Node.js слушает
loopback-интерфейс; наружу приложение будет доступно через nginx.

## Настройка nginx и HTTPS

### 1. Подключите домен

На локальном компьютере измените `server_name` в
[`deploy/nginx-site.conf`](./deploy/nginx-site.conf) на ваш домен. Передайте файл
на сервер:

```powershell
scp deploy/nginx-site.conf ubuntu@SERVER_IP:/tmp/sport-symbol-nginx.conf
```

На сервере добавьте конфигурацию и включите сайт:

```bash
sudo install -o root -g root -m 644 /tmp/sport-symbol-nginx.conf /etc/nginx/sites-available/sport-symbol
sudo ln -s /etc/nginx/sites-available/sport-symbol /etc/nginx/sites-enabled/sport-symbol
sudo nginx -t
sudo systemctl reload nginx
```

Если включена стандартная страница nginx, отключите её командой
`sudo rm /etc/nginx/sites-enabled/default`, затем повторите `nginx -t` и reload.

### 2. Выпустите TLS-сертификат

Убедитесь, что DNS уже указывает на этот сервер и порт 80 доступен снаружи.
Подставьте домен; добавляйте `-d www.example.com`, только если создали для него
DNS-запись:

```bash
sudo certbot --nginx -d example.com
```

Certbot настроит HTTPS и перенаправление HTTP. Проверьте автоматическое
обновление сертификата:

```bash
sudo certbot renew --dry-run
```

## Первый запуск и администратор

Запустите приложение:

```bash
sudo systemctl start sport-symbol
sudo systemctl status sport-symbol --no-pager
sudo journalctl -u sport-symbol -n 100 --no-pager
```

Проверка через HTTPS:

```bash
curl -fsS https://example.com/api/health
```

При первом успешном запуске SQLite-файл создаётся автоматически в
`/var/lib/sport-symbol`, шифруется SQLCipher и наполняется начальными товарами.
Если ключ шифрования изменён после создания базы, приложение не сможет открыть
файл. Не удаляйте существующую базу для «исправления» ошибки.

Откройте сайт и зарегистрируйте аккаунт `simvol-sporta@yandex.ru`, затем
подтвердите email по коду из письма. Этот аккаунт единственный получает права
администратора в production; прежние роли администратора для остальных
аккаунтов будут сняты при запуске сервера. Не используйте тестовые локальные
учетные данные в production. В админ-панели настройте ЮKassa. URL webhook:
`https://example.com/api/payments/webhook`; включите события
`payment.succeeded` и `payment.canceled`.

## Сборка и публикация фронтенда

После первичной установки сервера выполняйте публикацию с компьютера
разработчика из каталога `sport_symbol`:

```powershell
.\scripts\deploy.ps1 -Target ubuntu@SERVER_IP
```

Скрипт вызывает `npm run build`, загружает локальный `dist` по SSH, выставляет
права чтения для пользователя сервиса `sport-symbol`, перезапускает службу и
проверяет главную страницу на сервере. Для ручной публикации:

```powershell
npm run build
scp -r dist ubuntu@SERVER_IP:/opt/sport-symbol/
ssh ubuntu@SERVER_IP "sudo systemctl restart sport-symbol"
```

Публичный сервер не собирает фронтенд. Он обслуживает переданный `dist`, API и
SQLite. Для одной только смены интерфейса зависимости устанавливать на сервере
повторно не нужно.

## Обновление серверного кода

При изменении API, `server.js`, `server/_lib.js` или серверной схемы:

1. Создайте резервную копию БД и сохраните ключи.
2. Локально передайте обновлённые серверные файлы в `/opt/sport-symbol`
   (как при первичной установке: `server.js`, `api`, `server`, `src\data`,
   `package.json` и `package-lock.json`).
3. На сервере выполните `cd /opt/sport-symbol && npm ci --omit=dev`.
4. Перезапустите `sudo systemctl restart sport-symbol` и проверьте
   `sudo journalctl -u sport-symbol -n 100 --no-pager` и `/api/health`.
5. При необходимости отдельно опубликуйте новый `dist`.

Новая схема SQLite не импортирует автоматически данные из PostgreSQL. Если в
старой базе есть аккаунты, заказы или настройки оплаты, не удаляйте и не
перезаписывайте её: сначала сделайте резервную копию и подготовьте проверенную
миграцию данных. Не используйте старый пароль/токен из прежнего README; если он
когда-либо применялся или README уже публиковался, немедленно отзовите и замените
его во всех местах использования. Удаление секрета новым коммитом не очищает
историю Git.

## Резервное копирование и восстановление

Остановите приложение перед копированием файла: SQLite использует WAL, и при
работающем сервисе одной копии основного файла может быть недостаточно.

```bash
sudo systemctl stop sport-symbol
sudo install -d -o root -g root -m 700 /var/backups/sport-symbol
sudo cp --preserve=mode,timestamps /var/lib/sport-symbol/sport-symbol.sqlite \
  /var/backups/sport-symbol/sport-symbol-$(date +%F-%H%M).sqlite
sudo systemctl start sport-symbol
```

Делайте зашифрованную резервную копию в другом надёжном месте и отдельно
сохраняйте `SQLITE_ENCRYPTION_KEY`, `JWT_SECRET` и `PAYMENT_ENCRYPTION_KEY` в
менеджере секретов. Не храните единственную копию ключа рядом с базой.
Периодически проверяйте восстановление на отдельном экземпляре сервера с тем же
`SQLITE_ENCRYPTION_KEY`. Никогда не загружайте production-базу в репозиторий.

## Безопасность и диагностика

- SQL использует bind-параметры, значения пользователя не подставляются в SQL
  строку. Идентификаторы динамического `IN` создаются отдельно для каждого
  элемента и остаются параметрами запроса.
- SQLite шифруется SQLCipher отдельным 256-битным ключом. Реквизиты ЮKassa
  дополнительно шифруются AES-256-GCM; пароли пользователей хранятся как хеши
  scrypt, сессия — в `HttpOnly` cookie.
- Секреты доступны только серверу через `/etc/sport-symbol/app.env`; не задавайте
  их как `VITE_*`, не коммитьте `local.env` или `.env` и не помещайте ключи в
  командную историю.
- Порт 3000 доступен только локально. В firewall открыты только SSH, HTTP и
  HTTPS. Перед обновлением Ubuntu и nginx проверяйте доступность сайта и
  резервных копий.
- Потеря `SQLITE_ENCRYPTION_KEY` делает базу невосстановимой. Ротация этого ключа
  требует отдельной миграции с перекодированием БД, простая замена значения
  приведёт к отказу запуска.

Полезные команды:

```bash
sudo systemctl status sport-symbol --no-pager
sudo journalctl -u sport-symbol -f
sudo nginx -t
sudo systemctl status nginx --no-pager
curl -fsS https://example.com/api/health
df -h
free -h
swapon --show
```

Если сервис не запускается, сначала проверьте журнал systemd, доступность
`/var/lib/sport-symbol`, права на `/etc/sport-symbol/app.env` и совпадение
`SQLITE_ENCRYPTION_KEY` с ключом, которым была создана база. Не публикуйте
содержимое env-файлов или журналов, если в них могут быть секреты.

Если в журнале есть `EACCES` для `/opt/sport-symbol/dist/index.html`, исправьте
права на статические файлы и проверьте чтение от имени пользователя сервиса:

```bash
sudo chown -R root:sport-symbol /opt/sport-symbol/dist
sudo find /opt/sport-symbol/dist -type d -exec chmod 755 {} +
sudo find /opt/sport-symbol/dist -type f -exec chmod 644 {} +
sudo -u sport-symbol test -r /opt/sport-symbol/dist/index.html
curl -fsS http://127.0.0.1:3000/ >/dev/null
```
