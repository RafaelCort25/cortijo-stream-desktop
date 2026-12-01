# Cortijo Stream — escritorio (Tauri 2 + sidecar Node)

Contenedor de escritorio que arranca el núcleo como proceso hijo, espera su handshake y
abre la interfaz en una ventana nativa. No requiere Node instalado en el equipo.

## Qué incluye

- **Supervisor Rust**: lanza el servidor, lee el puerto elegido y espera a que responda
  antes de mostrar la ventana.
- **Empaquetado**: `scripts/bundle-server.mjs` genera un único `server.mjs` con esbuild y
  copia el runtime de Node y la interfaz a `resources/`.
- **Instalador NSIS** por usuario, sin permisos de administrador.
- **Robustez**: WebView2 con carpeta de datos propia, watchdog que cierra el sidecar si el
  proceso padre desaparece, y base de datos autorreparable al arrancar.

## Cómo compilarlo

```bash
npm install
npm run bundle          # prepara src-tauri/resources
npm run build           # genera el instalador NSIS
```

Salida: `src-tauri/target/release/bundle/nsis/`.

## Qué NO está en este repositorio

`src-tauri/target/`, `src-tauri/resources/` y `node_modules/` — artefactos de compilación.
