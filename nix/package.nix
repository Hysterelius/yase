# The yase server and admin CLI. Only the server and core sources are copied.
# The four npm dependencies are fetched by the hashes in bun.lock.
{ lib, stdenvNoCC, bun, fetchurl, makeWrapper }:

let
  npm = name: version: hash: {
    inherit name;
    src = fetchurl {
      url = "https://registry.npmjs.org/${name}/-/${baseNameOf name}-${version}.tgz";
      inherit hash;
    };
  };
  deps = [
    (npm "@noble/hashes" "2.4.0" "sha512-X5XaVWZIBCT7HHZGm5I7ZQXDwLG+bGXuSrMQAW+7Zvl87h1kmc1ZB1VSRJcpUfoUrGQp4Fkoxm5kZ+Ms+aW+eA==")
    (npm "citty" "0.2.2" "sha512-+6vJA3L98yv+IdfKGZHBNiGW5KHn22e/JwID0Strsz8h4S/csAu/OuICwxrg44k5MRiZHWIo8XXuJgQTriRP4w==")
    (npm "hash-wasm" "4.13.0" "sha512-GrWl7wsV46fKIXQZB5ebskLZLAmKL6d9RS0fspCxDeQyjoNu1AfTJTMLPOJyfzaQm0ldFiwFN21/w+sE/kgEFQ==")
    (npm "qrcode-generator" "2.0.4" "sha512-mZSiP6RnbHl4xL2Ap5HfkjLnmxfKcPWpWe/c+5XxCuetEenqmNFf1FH/ftXPCtFG5/TDobjsjz6sSNL0Sr8Z9g==")
  ];
  fs = lib.fileset;
in
stdenvNoCC.mkDerivation {
  pname = "yase-server";
  version = (lib.importJSON ../packages/server/package.json).version;

  src = fs.toSource {
    root = ../.;
    fileset = fs.unions [
      ../tsconfig.base.json
      ../packages/core/package.json
      ../packages/core/tsconfig.json
      ../packages/core/src
      ../packages/server/package.json
      ../packages/server/tsconfig.json
      ../packages/server/src
    ];
  };

  nativeBuildInputs = [ makeWrapper ];
  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall
    app=$out/lib/yase
    mkdir -p $app $out/bin
    cp -r tsconfig.base.json packages $app/
    mkdir -p $app/node_modules/@yase
    ln -s ../../packages/core $app/node_modules/@yase/core
    ${lib.concatMapStrings (d: ''
      mkdir -p $app/node_modules/${d.name}
      tar -xzf ${d.src} -C $app/node_modules/${d.name} --strip-components=1
    '') deps}
    makeWrapper ${lib.getExe bun} $out/bin/yase-server --add-flags $app/packages/server/src/cli.ts
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    export HOME=$TMPDIR YASE_DATA=$TMPDIR/data
    out_text=$($out/bin/yase-server 2>&1 || true)
    echo "$out_text"
    echo "$out_text" | grep -q "yase-server serve"
    YASE_PUBLIC_URL=https://y.example $out/bin/yase-server vault create check | grep -q "vault id:"
  '';

  meta = {
    description = "Server for yase, end-to-end encrypted Obsidian sync";
    homepage = "https://github.com/Hysterelius/yase";
    license = lib.licenses.mit;
    mainProgram = "yase-server";
    platforms = bun.meta.platforms;
  };
}
