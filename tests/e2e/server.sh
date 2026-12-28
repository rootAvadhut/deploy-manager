#!/usr/bin/env bash
# Turns the throwaway Linux machine of a GitHub workflow into a server like the ones people deploy to.
# usage, as root: tests/e2e/server.sh login|docker|people|tomcat|systemd <folder with the built apps>
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || { echo "::error::This changes logins and services, so it only runs on a throwaway GitHub machine, not here (${GITHUB_ACTIONS:-}, ${RUNNER_ENVIRONMENT:-})."; exit 1; }
part=$1 apps=$2
# The log of a run needs an account to read, so the reason of a failure also goes on its page.
set -E
log=$(mktemp)
exec > >(tee "$log") 2>&1
trap 'line=$LINENO command=$BASH_COMMAND; sleep 1; echo "::error title=Line $line::$command%0A$(tail -n 25 "$log" | sed "s/%/%25/g" | sed -z "s/\n/%0A/g")"' ERR

answers() { # url, expected text
  for _ in $(seq 60); do [ "$(curl -s -m 5 "$1")" = "$2" ] && return; sleep 2; done
  echo "::error::$1 does not answer \"$2\""; return 1
}

logins() {
  local password; password=$(openssl rand -base64 24)
  echo "::add-mask::$password"
  echo "E2E_PASSWORD=$password" >> "$GITHUB_ENV"
  # deployer may use sudo without a password, plain may not use it at all.
  for user in deployer plain; do useradd -m -s /bin/bash "$user"; done
  echo 'deployer ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/deployer
  for user in root deployer plain; do echo "$user:$password" | chpasswd; done

  ssh-keygen -q -t ed25519 -N '' -f "$apps/key"
  ssh-keygen -q -t ed25519 -N "$password" -f "$apps/locked-key"
  ssh-keygen -q -t ed25519 -N '' -f "$apps/unknown-key"
  for home in /root /home/deployer; do
    install -d -m 700 "$home/.ssh"
    cat "$apps/key.pub" "$apps/locked-key.pub" > "$home/.ssh/authorized_keys"
    chown -R --reference="$home" "$home/.ssh"
  done
  chown "$SUDO_USER" "$apps"/*key*

  # 2222 takes passwords and keys. 2223 takes no key and asks for the password like a question, as many company servers do.
  ssh-keygen -A
  mkdir -p /run/sshd
  local common='PermitRootLogin yes\nUsePAM yes\nSubsystem sftp internal-sftp\nStrictModes yes'
  printf "Port 2222\n$common\nPasswordAuthentication yes\nKbdInteractiveAuthentication no\nPidFile /run/sshd/2222.pid\n" > /etc/ssh/e2e-2222
  printf "Port 2223\n$common\nPasswordAuthentication no\nKbdInteractiveAuthentication yes\nPubkeyAuthentication no\nPidFile /run/sshd/2223.pid\n" > /etc/ssh/e2e-2223
  # New versions stop answering an address after a few wrong logins, and these tests make many of them on purpose.
  if /usr/sbin/sshd -t -f /etc/ssh/e2e-2222 -o 'PerSourcePenalties no'; then echo 'PerSourcePenalties no' | tee -a /etc/ssh/e2e-2222 >> /etc/ssh/e2e-2223; fi
  for port in 2222 2223; do /usr/sbin/sshd -f "/etc/ssh/e2e-$port"; done
}

docker_stack() {
  mkdir -p /root/acme
  { echo 'services:'
    port=8081
    for service in orders-service billing-service; do
      mkdir -p "/root/acme/$service"
      cp "$apps/one/acme-$service.jar" "/root/acme/$service/"
      printf 'FROM eclipse-temurin:17-jre-alpine\nCOPY acme-%s.jar /app/app.jar\nENTRYPOINT ["java", "-jar", "/app/app.jar"]\n' "$service" > "/root/acme/$service/Dockerfile"
      cat <<EOF
  $service:
    build: ./$service
    restart: unless-stopped
    ports: ['$port:8080']
    healthcheck:
      test: wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
      interval: 5s
      timeout: 5s
      retries: 3
      start_period: 60s
EOF
      port=$((port + 1))
    done
  } > /root/acme/docker-compose.yml
  docker compose --project-directory /root/acme up -d --build --quiet-pull
  answers http://localhost:8081/ one
  answers http://localhost:8082/ one
}

tomcat() {
  mkdir -p /opt/tomcat /root/crm_build
  tar -xzf "$apps"/tomcat-9.0.55.tar.gz -C /opt/tomcat
  local home=/opt/tomcat/apache-tomcat-9.0.55
  # Two clients in one Tomcat, and the upload folder already holds the first WAR under the name people gave it.
  cp "$apps/one/crm-api.war" "$home/webapps/clientone-crm-api.war"
  cp "$apps/clienttwo/crm-api.war" "$home/webapps/clienttwo-crm-api.war"
  cp "$apps/one/crm-api.war" /root/crm_build/backend-build-clientone-11-08-26-1045.war
  "$home/bin/catalina.sh" start
  answers http://localhost:8080/clientone-crm-api/ one
  answers http://localhost:8080/clienttwo-crm-api/ one
}

systemd_service() {
  useradd -r acme
  mkdir -p /opt/acme
  install -o acme -g acme -m 640 "$apps/one/acme-billing-service.jar" /opt/acme/
  cat > /etc/systemd/system/acme-billing.service <<EOF
[Service]
User=acme
ExecStart=$JAVA_HOME/bin/java -jar /opt/acme/acme-billing-service.jar --server.port=8090
Restart=always
RestartSec=2
EOF
  systemctl daemon-reload
  systemctl start acme-billing
  answers http://localhost:8090/ one
}

logins
case $part in
  login) ;;
  docker|people) docker_stack ;;
  tomcat) tomcat ;;
  systemd) systemd_service ;;
  *) echo "Unknown part: $part"; exit 1 ;;
esac
