{ lib, buildNpmPackage, nodejs_26 }:

buildNpmPackage {
  pname = "pagecat";
  version = (lib.importJSON ./package.json).version;

  src = ./.;

  nodejs = nodejs_26;

  npmDepsHash = "sha256-gQTQNPX7iJfvwUhLM1rMUCGVrIRXaDZzY3MTfbDSGy8=";

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    usage=$($out/bin/pagecat 2>&1 || true)
    grep -q "usage: pagecat" <<< "$usage"
    runHook postInstallCheck
  '';

  meta.mainProgram = "pagecat";
}
