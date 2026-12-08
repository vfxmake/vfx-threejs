import { Matrix4, Quaternion, Vector3 } from 'three';

export const unityVector = ({ x, y, z }) => new Vector3(x, y, -z);
export const unityRotation = ({ x, y, z, w }) => new Quaternion(-x, -y, z, w).normalize();
const forward = new Vector3(0, 0, -1);
const right = new Vector3(1, 0, 0);
const up = new Vector3(0, 1, 0);

export function worldPose(object, position, rotation) {
  object.position.copy(position);
  object.quaternion.copy(rotation);
  if (object.parent) {
    object.parent.worldToLocal(object.position);
    object.quaternion.premultiply(object.parent.getWorldQuaternion(new Quaternion()).invert());
  }
  object.updateWorldMatrix(true, true);
}

export function aimForward(object, target, position = object.getWorldPosition(new Vector3())) {
  const direction = new Vector3().subVectors(target, position);
  if (direction.lengthSq() < 1e-12) return;
  const rotation = new Quaternion().setFromRotationMatrix(new Matrix4().lookAt(position, target, up));
  worldPose(object, position, rotation);
}

function viewportSize(camera, depth, perspective = false) {
  if (perspective) {
    const fov = camera.userData.unityVerticalFovDegrees ?? camera.getEffectiveFOV?.() ?? 60;
    const height = 2 * depth * Math.tan(fov * Math.PI / 360);
    return [height * (camera.aspect ?? (camera.right - camera.left) / (camera.top - camera.bottom)), height];
  }
  const m = camera.projectionMatrix.elements;
  const scale = camera.isPerspectiveCamera ? depth : 1;
  return [2 * scale / Math.abs(m[0]), 2 * scale / Math.abs(m[5])];
}

function fitPlane(plane, width, height) {
  let widthUnit = 1;
  let heightUnit = 1;
  if (plane.parent) {
    const matrix = plane.parent.matrixWorld;
    const basis = new Vector3().setFromMatrixPosition(matrix);
    widthUnit = right.clone().applyQuaternion(plane.quaternion).applyMatrix4(matrix).sub(basis).length();
    heightUnit = up.clone().applyQuaternion(plane.quaternion).applyMatrix4(matrix).sub(basis).length();
  }
  if (widthUnit <= 0 || heightUnit <= 0) return false;
  plane.scale.set(width / widthUnit, height / heightUnit, plane.scale.z);
  plane.updateWorldMatrix(true, true);
  return true;
}

export function postProcessController(host, plane, config) {
  const authoredVisible = plane.visible;
  let cameraOverride;
  let bound = false;
  return {
    bindCamera(camera) { cameraOverride = camera; },
    prepare(camera) {
      camera = cameraOverride ?? camera;
      const depth = camera?.near + config.nearClipOffset;
      bound = false;
      if (!camera?.visible || depth <= camera.near || depth >= camera.far) {
        plane.visible = false;
        return;
      }
      const rotation = camera.getWorldQuaternion(new Quaternion());
      const origin = camera.getWorldPosition(new Vector3());
      const direction = forward.clone().applyQuaternion(rotation);
      worldPose(host, origin.addScaledVector(direction, camera.near), rotation);
      const z = new Vector3(0, 0, -depth).applyMatrix4(camera.projectionMatrix).z;
      worldPose(plane, new Vector3(0, 0, z).unproject(camera), rotation);
      const size = viewportSize(camera, depth);
      bound = fitPlane(plane, size[0] * config.coverageScale, size[1] * config.coverageScale);
      plane.visible = bound && authoredVisible;
    },
    get bound() { return bound; },
    dispose() { bound = false; plane.visible = authoredVisible; },
  };
}

export function cameraController(host, config, viewportTarget) {
  const plane = viewportTarget ?? host;
  let cameraOverride;
  let lastViewport;
  return {
    bindCamera(camera) { cameraOverride = camera; lastViewport = null; },
    prepare(camera, viewport) {
      camera = cameraOverride ?? camera;
      if (!camera?.visible) return;
      const rotation = camera.getWorldQuaternion(new Quaternion());
      const origin = camera.getWorldPosition(new Vector3());
      const direction = forward.clone().applyQuaternion(rotation);
      if (config.mode === 2) {
        const position = host.getWorldPosition(new Vector3());
        aimForward(host, position.clone().addScaledVector(direction, config.turnOver ? 1 : -1), position);
        return;
      }
      const compensation = config.scaleCompensation;
      if (config.mode === 3) {
        if (config.placeAtCameraOffset)
          worldPose(host, unityVector(config.cameraOffset).applyQuaternion(rotation).add(origin), rotation);
        const depth = plane.getWorldPosition(new Vector3()).sub(origin).dot(direction);
        if (depth > 0) {
          const [width, height] = viewportSize(camera, depth);
          fitPlane(plane, width * compensation, height * compensation);
        }
        return;
      }
      const distance = config.mode === 1 ? camera.near + config.nearOffset :
        host.getWorldPosition(new Vector3()).distanceTo(origin);
      if (config.mode === 1) worldPose(host, origin.addScaledVector(direction, distance), rotation);
      else {
        const key = viewport ? `${viewport.z}/${viewport.w}` : `${camera.aspect}`;
        if (key === lastViewport) return;
        lastViewport = key;
      }
      const [width, height] = viewportSize(camera, distance, config.mode === 0);
      host.scale.set(width * compensation, height * compensation, 1);
      host.updateWorldMatrix(true, true);
    },
  };
}
