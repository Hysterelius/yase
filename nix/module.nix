# NixOS module: services.yase. See docs/OPERATIONS.md.
self:
{ config, lib, pkgs, ... }:

let
  cfg = config.services.yase;
  inherit (lib) mkOption mkEnableOption mkIf types optionalAttrs;
  tls = cfg.tls.certFile != null;
  env = {
    YASE_DATA = cfg.dataDir;
    PORT = toString cfg.port;
    YASE_HOST = cfg.host;
    YASE_PUBLIC_URL = cfg.publicUrl;
  } // optionalAttrs (cfg.trustProxy != null) { TRUST_PROXY = cfg.trustProxy; }
    // optionalAttrs tls { YASE_HTTP3 = if cfg.tls.http3 then "1" else "0"; }
    // cfg.environment;
  # Admin commands run as the service user, with the same settings.
  admin = pkgs.writeShellScriptBin "yase-admin" ''
    exec ${pkgs.util-linux}/bin/runuser -u yase -- ${pkgs.coreutils}/bin/env \
      ${lib.concatStringsSep " " (lib.mapAttrsToList (k: v: "${k}=${lib.escapeShellArg v}") env)} \
      ${lib.getExe cfg.package} "$@"
  '';
in
{
  options.services.yase = {
    enable = mkEnableOption "the yase sync server";
    package = mkOption {
      type = types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.yase-server;
      defaultText = lib.literalExpression "yase.packages.\${system}.yase-server";
    };
    host = mkOption { type = types.str; default = "0.0.0.0"; description = "Address to listen on. Use 127.0.0.1 behind a local proxy or tunnel."; };
    port = mkOption { type = types.port; default = 8787; };
    dataDir = mkOption { type = types.path; default = "/var/lib/yase"; };
    publicUrl = mkOption { type = types.str; example = "https://yase.example.com"; description = "Address used in setup links."; };
    trustProxy = mkOption {
      type = types.nullOr (types.enum [ "1" "cloudflare" ]);
      default = null;
      description = ''"cloudflare" reads CF-Connecting-IP, "1" reads X-Forwarded-For. Leave null with nothing in front.'';
    };
    tls = {
      certFile = mkOption { type = types.nullOr types.path; default = null; description = "PEM certificate chain. Set with keyFile to let yase do TLS."; };
      keyFile = mkOption { type = types.nullOr types.path; default = null; };
      http3 = mkOption {
        type = types.bool;
        default = cfg.trustProxy == null;
        defaultText = lib.literalExpression "config.services.yase.trustProxy == null";
        description = "Also serve HTTP/3 over UDP when TLS is on. Off behind a proxy, which only reaches yase over TCP.";
      };
    };
    openFirewall = mkOption { type = types.bool; default = false; description = "Open the port for TCP, and UDP when HTTP/3 is on."; };
    environment = mkOption {
      type = types.attrsOf types.str;
      default = { };
      example = { YASE_GC_HOUR = "4"; };
      description = "More settings from docs/OPERATIONS.md.";
    };
  };

  config = mkIf cfg.enable {
    assertions = [{
      assertion = (cfg.tls.certFile == null) == (cfg.tls.keyFile == null);
      message = "services.yase.tls: set both certFile and keyFile, or neither.";
    }];

    users.users.yase = { isSystemUser = true; group = "yase"; home = cfg.dataDir; };
    users.groups.yase = { };
    environment.systemPackages = [ admin ];

    networking.firewall = mkIf cfg.openFirewall {
      allowedTCPPorts = [ cfg.port ];
      allowedUDPPorts = lib.optional (tls && cfg.tls.http3) cfg.port;
    };

    systemd.tmpfiles.rules = [ "d ${cfg.dataDir} 0750 yase yase - -" ];

    systemd.services.yase = {
      description = "yase sync server";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];
      environment = env;
      # systemd hands the certificate to the service, so it can stay owned by root or acme.
      script = ''
        ${lib.optionalString tls ''
          export YASE_TLS_CERT="$CREDENTIALS_DIRECTORY/cert" YASE_TLS_KEY="$CREDENTIALS_DIRECTORY/key"
        ''}
        exec ${lib.getExe cfg.package} serve
      '';
      serviceConfig = {
        User = "yase";
        Group = "yase";
        Restart = "on-failure";
        LoadCredential = lib.optionals tls [ "cert:${cfg.tls.certFile}" "key:${cfg.tls.keyFile}" ];
        ReadWritePaths = [ cfg.dataDir ];
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        PrivateDevices = true;
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectControlGroups = true;
        RestrictSUIDSGID = true;
        LockPersonality = true;
        AmbientCapabilities = lib.optional (cfg.port < 1024) "CAP_NET_BIND_SERVICE";
      };
    };
  };
}
