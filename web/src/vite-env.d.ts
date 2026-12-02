/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_KEEPER_WALLET?: string;
  readonly VITE_RPC_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
