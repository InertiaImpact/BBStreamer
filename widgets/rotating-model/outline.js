import * as THREE from '../../vendor/three.module.js';

// Compare neighboring depths in screen space so overlapping parts retain
// a visible boundary even when their filament colors are identical.
export function outlinedModel(renderer) {
  const target = new THREE.WebGLRenderTarget(1, 1, {
    depthTexture: new THREE.DepthTexture(1, 1),
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter
  });
  const uniforms = {
    image: { value: target.texture },
    depths: { value: target.depthTexture },
    pixel: { value: new THREE.Vector2() },
    depthScale: { value: 1 },
    perspectiveNear: { value: 0 },
    farPlane: { value: 1 }
  };
  const material = new THREE.ShaderMaterial({
    uniforms,
    depthTest: false,
    depthWrite: false,
    vertexShader: `
      varying vec2 coord;
      void main() {
        coord = uv;
        gl_Position = vec4(position.xy, 0., 1.);
      }`,
    fragmentShader: `
      varying vec2 coord;
      uniform sampler2D image, depths;
      uniform vec2 pixel;
      uniform float depthScale, perspectiveNear, farPlane;
      float depthAt(vec2 shift) {
        float d = texture2D(depths, coord + shift * pixel).r;
        if (perspectiveNear == 0. || d >= 1.) return d;
        return perspectiveNear / mix(farPlane, perspectiveNear, d);
      }
      void main() {
        float z = depthAt(vec2(0.));
        vec2 sampleAt = coord;
        // Fill tiny gaps between adjacent extrusion lines.
        for (int i=-1; i<=1; i++) {
          for (int j=-1; j<=1; j++) {
            vec2 delta = vec2(float(i),float(j));
            float d = depthAt(delta);
            if (d < z) {
              z = d;
              sampleAt = coord + delta * pixel;
            }
          }
        }
        if (z >= 1.) discard;
        vec4 sides = vec4(depthAt(vec2(-3.,0.)),depthAt(vec2(3.,0.)),
                          depthAt(vec2(0.,-3.)),depthAt(vec2(0.,3.)));
        vec4 dz = (sides - z) * depthScale;
        float jump = max(max(dz.x,dz.y),max(dz.z,dz.w));
        float edge = smoothstep(12.,28.,jump);
        vec2 slope = clamp(vec2(dz.y-dz.x,dz.w-dz.z)/6.,-2.,2.);
        vec3 normal = normalize(vec3(slope,1.));
        float light = .35 + .65 * max(dot(normal,normalize(vec3(-.55,.75,.75))),0.);
        vec3 base = texture2D(image,sampleAt).rgb;
        gl_FragColor = vec4(mix(base * light,vec3(.008,.012,.022),edge * .83),1.);
        #include <colorspace_fragment>
      }`
  });
  const pass = new THREE.Scene();
  pass.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material));
  const screen = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 2);
  screen.position.z = 1;
  return (scene, camera, radius) => {
    const {width, height} = renderer.domElement;
    target.setSize(width, height);
    uniforms.pixel.value.set(1 / width, 1 / height);
    uniforms.perspectiveNear.value = camera.isPerspectiveCamera ? camera.near : 0;
    uniforms.farPlane.value = camera.far;
    uniforms.depthScale.value = (camera.far - camera.near) * Math.min(width, height) / (2 * radius);
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    renderer.render(pass, screen);
  };
}
