# Windows mutant logs, GitHub run 48767236842 (fix round 2)

Re-homed copy of the Windows mutant legs of GitHub run 48767236842 (attempt 1), snapshot of 26ce97b56 (sourceTree 467a866680633df98a9505ecc493d44c216de156), the first Windows mutant run with the git-shim.exe cwd fix. The earlier run, 48719497153, is under `../../fix/gh-win/` and predates the fix.

`collect.mjs` refuses these logs at their natural destination (paths of 206 to 253 characters, over `MAX_PATH_CHARS`), so, by the same one-off exception the Lead authorized for run 48719497153, the run was collected OUTSIDE the repository (`collect.mjs <dl> <scratch dir> --tree 467a8666…`, EXIT=0, six legs each `EXIT=0`, `sourceTip=26ce97b568c5714967938e3045e0aaf35ca022fa`, `run=48767236842.1`) and each file was copied byte-for-byte (`cp`) to the short path below. sha256 of the collected original and of the copy were computed with `sha256sum` and are EQUAL for all 25 files; the copy's hash is that of the committed blob (LF), so verify with `git show HEAD:<path> | sha256sum`.

Original path of a short path `m<num>/<name>`, under the collect output root, with `<job>` = `windows-m<num>-<mutant id>` and the artifact folder `judge-<job>/`:

| short name | original |
|---|---|
| `log.txt` | `judge-<job>/<job>-logs/mutant-<mutant id>.txt` |
| `provenance.txt` | `judge-<job>/<job>-provenance.txt` |
| `report.json.txt` | `judge-<job>/<job>-report.json` |
| `summary.txt` | `judge-<job>/<job>.txt` |
| `SUMMARY.txt` (top of `gh-win/`) | `SUMMARY.txt` |

The mutant ids are the ones in `mutants/fsgit-r34-mutants.mjs` (`m00-control-identity`, `m6910-control-identity-fsgit-r34-keep-work-failsafe`, and m6906 to m6909 by their full ids there).

| short path (under `fix2/`) | sha256 of the collected original | sha256 of the re-homed copy |
|---|---|---|
| `gh-win/SUMMARY.txt` | 3bffed91f88f3672584c829ca814cff2f61985515bcd59f8c315388aa566f87d | 3bffed91f88f3672584c829ca814cff2f61985515bcd59f8c315388aa566f87d |
| `gh-win/m00/log.txt` | 19d6c6a5158016d15db88ce2e17b755ec821abb31e97910bdc97b2b34b4a18c0 | 19d6c6a5158016d15db88ce2e17b755ec821abb31e97910bdc97b2b34b4a18c0 |
| `gh-win/m00/provenance.txt` | fcd4db309763a547bb82bff920e41fe4c68dcd551f9c2043f220284a647b25c4 | fcd4db309763a547bb82bff920e41fe4c68dcd551f9c2043f220284a647b25c4 |
| `gh-win/m00/report.json.txt` | 37517e5f3dc66819f61f5a7bb8ace1921282415f10551d2defa5c3eb0985b570 | 37517e5f3dc66819f61f5a7bb8ace1921282415f10551d2defa5c3eb0985b570 |
| `gh-win/m00/summary.txt` | 4ea78f3e28130c5343ea5c88f1abe3894ac8b4e117a54aba93acae1baca5d63a | 4ea78f3e28130c5343ea5c88f1abe3894ac8b4e117a54aba93acae1baca5d63a |
| `gh-win/m6906/log.txt` | 088c72108d3ed68538e304bccd75873afd2301c307948d6e44e731a98d074cbb | 088c72108d3ed68538e304bccd75873afd2301c307948d6e44e731a98d074cbb |
| `gh-win/m6906/provenance.txt` | c97bfddded728c9a28bf45e60b44a50a167741ed3b5c25969ec7cfa6f0dc1945 | c97bfddded728c9a28bf45e60b44a50a167741ed3b5c25969ec7cfa6f0dc1945 |
| `gh-win/m6906/report.json.txt` | a448a40c3caba9cb6499024ee9ae264fb6083db80a64a5862fd841aaeafbf92f | a448a40c3caba9cb6499024ee9ae264fb6083db80a64a5862fd841aaeafbf92f |
| `gh-win/m6906/summary.txt` | c54a1a793a6537792df6bc36d22fea0664bef0e60a393e633fec7f9018a2d71e | c54a1a793a6537792df6bc36d22fea0664bef0e60a393e633fec7f9018a2d71e |
| `gh-win/m6907/log.txt` | c1ffd32efec6c8b21a26eadbf150922b67da79897961abe082ff0e5f23657cd1 | c1ffd32efec6c8b21a26eadbf150922b67da79897961abe082ff0e5f23657cd1 |
| `gh-win/m6907/provenance.txt` | 038f9a4cc402c6ab1652f0b41b790de427b59e812fb12997950b9ea3e5b85600 | 038f9a4cc402c6ab1652f0b41b790de427b59e812fb12997950b9ea3e5b85600 |
| `gh-win/m6907/report.json.txt` | ace859fc33eb79559c80ef9165ce8a00b2aedc0094c7263d1abd3705917ac05b | ace859fc33eb79559c80ef9165ce8a00b2aedc0094c7263d1abd3705917ac05b |
| `gh-win/m6907/summary.txt` | 9b70cdb67149e642577c995eccb6ee09af45e32d403ae434e787f07fc73fbbc8 | 9b70cdb67149e642577c995eccb6ee09af45e32d403ae434e787f07fc73fbbc8 |
| `gh-win/m6908/log.txt` | c9fd1609ad8a5b7dbb0087f06f9ab330d2a5ba86cda1a56b8cb1307c04e68846 | c9fd1609ad8a5b7dbb0087f06f9ab330d2a5ba86cda1a56b8cb1307c04e68846 |
| `gh-win/m6908/provenance.txt` | 120becf401ede36f87868b98d8fa96789194a10c138de05eeaa5d5da99d68355 | 120becf401ede36f87868b98d8fa96789194a10c138de05eeaa5d5da99d68355 |
| `gh-win/m6908/report.json.txt` | 35ffd96a121698a29860809969d4af1671606a043bd26d6e85ab5a79ba1c4d83 | 35ffd96a121698a29860809969d4af1671606a043bd26d6e85ab5a79ba1c4d83 |
| `gh-win/m6908/summary.txt` | f902790fb6fde3dcdfe68c6e99e779f2e1678f43e2a9b6a011c09bf900f5fa37 | f902790fb6fde3dcdfe68c6e99e779f2e1678f43e2a9b6a011c09bf900f5fa37 |
| `gh-win/m6909/log.txt` | 1b5176a2525077f174662622f91098bd96b95a8b4a9e7506ebf2080831cfe508 | 1b5176a2525077f174662622f91098bd96b95a8b4a9e7506ebf2080831cfe508 |
| `gh-win/m6909/provenance.txt` | 5b7beef795abaad0ce9d9d5c43d86ab20df12180e13a962bde65beff66aab3c8 | 5b7beef795abaad0ce9d9d5c43d86ab20df12180e13a962bde65beff66aab3c8 |
| `gh-win/m6909/report.json.txt` | 83776f1dc8d8814bed62a9b09e9ad627ac9e8124a6a442557b9dd9764dc662ca | 83776f1dc8d8814bed62a9b09e9ad627ac9e8124a6a442557b9dd9764dc662ca |
| `gh-win/m6909/summary.txt` | 8f6f655ab1e0e4e4b5e210a4e7e0179b7957c722914f13691d12ad746fe8c826 | 8f6f655ab1e0e4e4b5e210a4e7e0179b7957c722914f13691d12ad746fe8c826 |
| `gh-win/m6910/log.txt` | be7f6eded0f78f67a1a6efba77bcbf8fd7e2429d27cfb776c06318d9def52acc | be7f6eded0f78f67a1a6efba77bcbf8fd7e2429d27cfb776c06318d9def52acc |
| `gh-win/m6910/provenance.txt` | f2b30c8e0b1b5694eb3315caaa540f60419b48097f76761d675577b83a3fcdd2 | f2b30c8e0b1b5694eb3315caaa540f60419b48097f76761d675577b83a3fcdd2 |
| `gh-win/m6910/report.json.txt` | 37517e5f3dc66819f61f5a7bb8ace1921282415f10551d2defa5c3eb0985b570 | 37517e5f3dc66819f61f5a7bb8ace1921282415f10551d2defa5c3eb0985b570 |
| `gh-win/m6910/summary.txt` | c4c84b6c794a8a37fa8508760fdfe0139d78421d7dc9052dc8f1a6c0994a2a3a | c4c84b6c794a8a37fa8508760fdfe0139d78421d7dc9052dc8f1a6c0994a2a3a |

The m00 and m6910 `report.json.txt` hashes match because both control legs carry the same report body.
