{
  description = "yase server: end-to-end encrypted Obsidian sync. https://github.com/Hysterelius/yase";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAll (pkgs: rec {
        yase-server = pkgs.callPackage ./nix/package.nix { };
        default = yase-server;
      });

      apps = forAll (pkgs: rec {
        yase-server = {
          type = "app";
          program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.yase-server}/bin/yase-server";
        };
        default = yase-server;
      });

      nixosModules.default = import ./nix/module.nix self;

      devShells = forAll (pkgs: {
        default = pkgs.mkShell { packages = [ pkgs.bun pkgs.sqlite pkgs.restic pkgs.openssl ]; };
      });
    };
}
