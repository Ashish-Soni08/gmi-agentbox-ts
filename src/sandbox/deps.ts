import type { PlaneClient } from "../core/plane.js";
import type { DataPlaneConnection } from "./types.js";

export const SANDBOX_V2_METADATA_LIMITS = {
  maxKeys: 64,
  maxKeyBytes: 128,
  maxValueBytes: 1024,
} as const;

export interface ControlPlaneDeps {
  readonly plane: PlaneClient;
  readonly defaultIdcName: string | undefined;
}

export interface DataPlaneDeps {
  readonly plane: PlaneClient;
  readonly connection: DataPlaneConnection;
}
