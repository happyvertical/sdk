---
'@happyvertical/sandbox': minor
---

Add hardened local Docker (`createDockerSandboxBackend`, `createDockerCliRunner`) and Kubernetes Pod (`createKubernetesSandboxBackend`, `createKubernetesTransport`) job-long `SandboxBackend` implementations with foreground-only exec timeout isolation, non-TTY stdio streaming, workspace-confined file I/O, and shared contract tests.
