# Deploy Manager

A Windows desktop app that builds Spring Boot projects and deploys them to Linux servers over SSH. One button runs Maven, finds the right JAR or WAR, uploads it, backs up the old one, restarts the service and waits until it works. It also deploys a JAR or WAR that another developer sent, and shows the logs of several services at once.

It works with Docker Compose services, Tomcat web apps, systemd services and your own restart commands. Nothing is installed on the server.

> **Early version.** Deployments, the automatic rollback and Roll back are tested on real Linux servers that exist only for the test. On live servers a few Docker and Tomcat deployments and one Roll back have run so far. Try your own setup on a test server first.

## What has been verified

| Area | State |
|---|---|
| Scanning real projects, Git details, real Maven builds | Verified |
| Login with a password, a key, a key with a passphrase, and with sudo | Tested on test servers |
| Creating a key after a login with a password | Tested on test servers, and in the installed app |
| Docker Compose, Tomcat 9 and systemd: deployment, automatic rollback and Roll back | Tested on test servers |
| Two services in one run, and a connection lost during a restart | Tested on test servers with Docker Compose |
| Two people on the same server at the same time | Tested on test servers with two copies of the app |
| Installing a new version over an old one | Tested on Windows, from 0.2.0. Settings, projects, servers, profiles and the saved password stay |
| A file from another developer, without having the project | Tested on a test server in the app window. On a live server only the steps before the deployment were checked |
| The app updates itself | Tested on Windows with an installed app and a newer version |
| Docker and Tomcat deployment, and Roll back of a Docker service, on a live server | Worked a few times |
| systemd deployment and automatic rollback on a live server | **Never run** |
| Checks before a deployment, comparing files, logs of six services at once | Verified on a live server, read-only |
| Download from a real Google Drive link | **Not tested** |
| Gradle projects | Detected, but a build was **never tried on a real one** |

The test servers are Linux machines of GitHub with a real SSH server, Docker, Tomcat 9.0.55 and systemd. They run small Spring Boot 2.7 apps and are deleted afterwards. See [the latest runs](https://github.com/rootAvadhut/deploy-manager/actions/workflows/real-tests.yml).

## Install

Download `Deploy-Manager-Setup-<version>.exe` from the [latest release](https://github.com/rootAvadhut/deploy-manager/releases/latest) and run it. Windows may show a SmartScreen warning because the installer is not signed. GitHub builds it from the public code and shows its SHA-256 checksum next to the file.

From version 0.3.0 on the app updates itself. It looks for a new version when it starts and every 4 hours, and downloads it by itself. Press **Update** at the bottom of the menu to install it at once. Otherwise it is installed when you close the app. Nothing is installed while a build or deployment runs. Older versions need this installer once more.

You need 64-bit Windows and Git. To build your projects, the PC also needs a JDK and Maven. The app finds them by itself. You can choose others in Settings.

## First use

The app has a user guide with pictures: press **Help** in the menu.

1. **Projects:** press Scan a folder, choose the folder with your clones, then tick the ones you want. Nothing in them is changed.
2. **Servers:** press Add server and paste your SSH command, for example `ssh -p 22 root@10.0.0.1`. The key your normal `ssh` command uses is filled in. Without a key you log in with a password once, and the app creates a key for the next time. If the server accepts only keys, the app says so and does not send the password. Keep Production if real clients use the server.
3. **Deployment Profiles:** press Set up from server, choose what runs there and the clone that builds it. A Docker stack creates one profile per service. A Tomcat app creates one profile, and you check its name and upload folder.
4. **Build Manager:** choose the clone, one or more services and the destination, then press Build & Deploy.

If your PC has never connected to the server, the app shows its fingerprint. Compare it with one you trust before you accept it.

To only build, press Build only. To deploy an older build again, open Deployment History, then Builds.

### The first deployment

1. Choose a quiet hour and a service that few people use.
2. Tell your colleagues, so nobody deploys at the same time.
3. Keep a terminal open on the server, and keep your own copy of the current file.
4. Watch the run to the end, then open the site yourself.
5. Try Roll back once, while you are still watching.

If the app says **THE SITE MAY BE DOWN**, it also shows the exact commands that put the old version back by hand.

## Login without a password

Keep "Create a key, so the password is needed only once" ticked when you add a server with a password. For a server you already have, press Test connection, then Create a key. The app then does this:

1. It logs in with the password and adds one line to `~/.ssh/authorized_keys` of that user. Other lines are not changed.
2. It logs in with the new key to prove that it works.
3. It deletes the saved password from your PC. If a step fails, the password stays in use and the app says why.

The password of the server does not change, so keep it somewhere safe. You need it again on another PC. The key belongs to this app, so your normal `ssh` command does not use it. To take the access away, delete the line with `deploy-manager` and your PC name from `authorized_keys` on the server. Removing the server from the app deletes the key on your PC, but not that line.

## A file from another developer

Someone without server access builds the JAR or WAR, zips it and shares it on Google Drive.

1. **Received Files:** download the ZIP in your browser and press Choose a ZIP, JAR or WAR. If the link is open to everyone, you can paste it instead. Such files often contain passwords, so ask the developer not to share them with everyone.
2. The app unzips it, checks every byte and shows which service and client it is for.
3. Press Deploy. Only the places that fit can be chosen.
4. The first time, press Set up from server and choose what the file replaces. You do not need the project of the other developer on your PC.
5. Read the comparison with the live file. It names what is new, changed and missing.

The list shows where each file is deployed. The Deploy button is off while a file is the newest one in every place it fits. The app knows only its own deployments. If somebody replaced the file by hand, choose the same file again to deploy it once more.

| The app finds | What happens |
|---|---|
| Another service, client or product | Refused |
| Exactly the file that is live | Nothing to deploy |
| Older than the live file, or parts of the live file are missing | You must tick that you asked the developer |
| New SQL scripts or changed setting names | Shown. The app never runs SQL |
| The live file changed after you compared | Stops, because a colleague may have deployed |

## Logs

Press Log on a deployment profile, or open Logs and choose up to 6 services. Every service has one tab.

- **Up to date or not:** the line above each log says when it was last checked and when the service last wrote something.
- **Find in all open logs:** every tab shows how often the text was found.
- **Errors only:** shows each error with its causes. A long stack trace opens with one click.
- **Copy:** Copy error takes one error with its whole stack trace. Copy all takes the whole log. Passwords are hidden, but customer data can remain.
- **Side by side:** shows two services next to each other.
- **Restarts:** a line in the log says when the service restarted or a new container took over.

The app reads the logs every 3 seconds with one read-only command per server. Nothing keeps running on the server.

Docker deletes the log of a container when a deployment replaces it. The app saves the last 5,000 lines first. You find them in Deployment History under "What the old version had logged". They are deleted after 30 days, at the next deployment.

## What a deployment does

1. Logs in to the server first and checks every target, so a wrong password or folder shows up before the build.
2. Builds the project. A failed or cancelled build is never deployed.
3. Finds the runnable JAR or WAR. If two could be right, it asks you.
4. Checks the target again: the folder and the file exist, there is enough disk space, and the file is for the same client as the live one.
5. Uploads under a temporary name and compares SHA-256 checksums. A WAR for Tomcat can also stay in the upload folder with date and time in its name, for example `crm-api-build-clientone-28-12-2026-03-02.war`.
6. Backs up the current file, and for Docker also keeps the current image.
7. Replaces the file in one move and restarts only this service. Tomcat reloads the app by itself.
8. Waits until the service works, then proves that the new version is the one running, and that its neighbours still work.

Several services run one after the other. A failure stops the rest.

### When something goes wrong

| Situation | What the app does |
|---|---|
| The new version does not start | Puts the old one back and checks that it works. You can turn this off in the profile |
| The service did not work before either | Leaves the new version and tells you |
| Another app in the same Tomcat stops answering | Finishes with a warning that names the app |
| Someone else replaced the file meanwhile | Touches nothing, so their work is not overwritten |
| The connection drops | Connects again and carries on. The restart finishes on the server by itself |
| The server stays unreachable | Changes nothing more and says that the state is not known |

You can cancel until step 7. After that the run finishes, so the server is not left half changed.

### Several people on one server

Everyone installs the app on their own PC and uses their own key. Reading logs, checking the status and deploying different services at the same time is always possible.

A service can be changed by only one person at a time. The app reserves it as soon as somebody presses **Build & Deploy**, before the build starts. Other people see this in Build Manager when they choose the project:

| Person A | What person B sees for this service |
|---|---|
| Builds it | "anna@PC-7 is building this to deploy it, started 13:05" |
| Has to choose a file | "anna@PC-7 is building this, and their app waits for an answer from them" |
| Deploys other services first | "anna@PC-7 deploys this soon, after other services" |
| Deploys it | "anna@PC-7 is deploying this, started 13:05" |
| Is finished | "anna@PC-7 is finished with it. Make sure that your code has their change before you deploy." |

Person B cannot deploy this service in the meantime, but can leave it out and deploy the others. The page looks again every 5 seconds.

- **Everyone needs version 0.2.4 or newer** to see this. Version 0.2.3 is refused, but only when its deployment starts. Older versions know nothing about it.
- **An app was closed during a build:** the service is free at once. When a PC was switched off, or the app was closed while it replaced the live file, it is free after 10 minutes. The same PC can go on at once.
- **A PC was asleep during a build:** it does not deploy when its reservation has ended, because somebody else may have deployed since.
- **Somebody deploys by hand:** the app cannot stop them. It replaces the live file only if it is still the one from the start of the run.
- **Roll back and Deployment History** are on the PC that deployed. Other people do not see them in their app.
- **Servers without the `flock` command** cannot reserve anything. The deployment log then says so.

The reservation is a small file next to the live one, for example `.deploy-manager-orders.jar.lock`. It holds the Windows user name, the PC name and what is going on, and it is deleted at the end.

### Why it does not use `docker compose restart`

Many Dockerfiles copy the JAR into the image. A plain restart would start the old image again. The app runs `docker compose up -d --build --no-deps <service>` instead.

## Where data is kept

| What | Where |
|---|---|
| Database, logs and built files | `%APPDATA%\Deploy Manager` |
| Keys that the app created | `%APPDATA%\Deploy Manager\keys`, encrypted |
| Backups on the server | `.deploy-manager/backups` inside the remote folder, or inside the upload folder for Tomcat. The newest 5 stay |
| Kept Docker images | `deploy-manager/rollback:<date>-<code>` |

Passwords and key passphrases are encrypted by Windows for your user account. Your own private key files stay where they are. Only their path is stored.

## Develop

You need Node.js 22.12 or 24.

```powershell
npm install
```

```powershell
npm run dev
```

| Command | Purpose |
|---|---|
| `npm run typecheck` | Type check |
| `npm test` | Unit tests |
| `npm run check:live` | Read-only checks against real projects and servers. Each file in `tests/live` names the variables it needs. Set `LIVE_BUILDS` only for throwaway clones |
| Workflow "Real tests" | Starts with every push to `main` or a `test/` branch. It deploys to real servers and updates an installed 0.2.0, on machines that GitHub deletes afterwards |
| `npm run dist` | All checks, then the Windows installer in `dist` |

## Limits

- All apps in one Tomcat share one process. Every reload uses some memory that comes back only when Tomcat restarts.
- Build & Deploy compares the new file with the live one only after the build. An older file gives a warning in the run, but does not stop it.
- WARs with date and time stay in the upload folder until you delete them.
- A log shows about the last 2,000 lines of a service. Older lines are only on the server.
- Files you edit while a build runs are not noticed.
- One server runs one deployment at a time.
- Rollback restores the file and the image. It does not undo database changes.
- Only the newest deployment of a profile can be rolled back.
- For sudo, the user must be able to run it without a password.

## License

[MIT](LICENSE)
