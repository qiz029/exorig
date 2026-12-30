import React, { useEffect, useRef, useState } from 'react';
import type { Mesh, Material } from 'three';
import { AlertTriangle, Box, Download, Grid3X3, Loader2, RotateCcw, RotateCw } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';

interface Model3DViewerProps {
  url: string;
  filename?: string;
  embeddedOnly?: boolean;
  initialAutoRotate?: boolean;
  heightClass?: string;
}

interface LiveThreeControls {
  setWireframe: (enabled: boolean) => void;
  setAutoRotate: (enabled: boolean) => void;
  resetView: () => void;
}

function hasWebGLSupport(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    if (typeof canvas.getContext !== 'function') return false;
    return Boolean(canvas.getContext('webgl2') || canvas.getContext('webgl'));
  } catch {
    return false;
  }
}

export const Model3DViewer: React.FC<Model3DViewerProps> = ({
  url,
  filename,
  embeddedOnly = false,
  initialAutoRotate = true,
  heightClass = 'h-[440px]',
}) => {
  const { tx } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const liveControlsRef = useRef<LiveThreeControls | null>(null);
  const wireframeRef = useRef(false);
  const [autoRotate, setAutoRotate] = useState(
    () => initialAutoRotate && !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  );
  const autoRotateRef = useRef(autoRotate);

  const [wireframe, setWireframe] = useState(false);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState<{ en: string; zh: string } | null>(null);

  useEffect(() => {
    wireframeRef.current = wireframe;
    liveControlsRef.current?.setWireframe(wireframe);
  }, [wireframe]);

  useEffect(() => {
    autoRotateRef.current = autoRotate;
    liveControlsRef.current?.setAutoRotate(autoRotate);
  }, [autoRotate]);

  useEffect(() => {
    let disposed = false;
    let rafId = 0;
    let resizeObserver: ResizeObserver | null = null;
    let visibilityObserver: IntersectionObserver | null = null;
    let cleanupThree: (() => void) | null = null;

    setStatus('loading');
    setErrorMessage(null);
    liveControlsRef.current = null;

    if (!hasWebGLSupport()) {
      setStatus('error');
      setErrorMessage({
        en: 'WebGL is unavailable in this browser environment. Download the 3D model to inspect locally.',
        zh: '当前浏览器环境不支持 WebGL，请下载 3D 模型到本地查看。',
      });
      return () => {
        disposed = true;
      };
    }

    const host = containerRef.current;
    if (!host) {
      return () => {
        disposed = true;
      };
    }

    void (async () => {
      try {
        const [THREE, { GLTFLoader }, { OrbitControls }] = await Promise.all([
          import('three'),
          import('three/examples/jsm/loaders/GLTFLoader.js'),
          import('three/examples/jsm/controls/OrbitControls.js'),
        ]);
        if (disposed || !containerRef.current) return;

        const width = host.clientWidth || 640;
        const height = host.clientHeight || 420;

        const scene = new THREE.Scene();
        scene.background = new THREE.Color('#080A0F');

        const camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 2000);
        camera.position.set(2.4, 1.8, 3.2);

        const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.setSize(width, height);
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.1;

        containerRef.current.innerHTML = '';
        containerRef.current.appendChild(renderer.domElement);

        // 3-point studio lighting + soft hemisphere fill
        const hemiLight = new THREE.HemisphereLight(0xe2e8f0, 0x0f172a, 0.9);
        scene.add(hemiLight);

        const keyLight = new THREE.DirectionalLight(0xffffff, 1.8);
        keyLight.position.set(5, 8, 6);
        scene.add(keyLight);

        const fillLight = new THREE.DirectionalLight(0x94a3b8, 0.85);
        fillLight.position.set(-6, 4, 4);
        scene.add(fillLight);

        const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.9);
        rimLight.position.set(0, 5, -7);
        scene.add(rimLight);

        const grid = new THREE.GridHelper(10, 20, 0x223044, 0x131b27);
        scene.add(grid);

        const controls = new OrbitControls(camera, renderer.domElement);
        controls.enableDamping = true;
        controls.dampingFactor = 0.07;
        controls.autoRotate = autoRotateRef.current;
        controls.autoRotateSpeed = 1.6;
        controls.target.set(0, 0.5, 0);
        controls.update();

        const initialCamPos = camera.position.clone();
        const initialTarget = controls.target.clone();
        let visible = true;
        let ready = false;
        let lastFrame = 0;
        const requestFrame = () => {
          if (!ready || !visible || disposed || rafId) return;
          rafId = window.requestAnimationFrame((now) => {
            rafId = 0;
            if (disposed || !visible) return;
            const dt = Math.min((now - lastFrame) / 1000, 0.05);
            lastFrame = now;
            // OrbitControls fires "change" until damping settles. A still scene
            // can then sleep until the next interaction or resize.
            controls.update(dt);
            renderer.render(scene, camera);
            if (controls.autoRotate) requestFrame();
          });
        };
        controls.addEventListener('change', requestFrame);
        if (typeof IntersectionObserver !== 'undefined') {
          visibilityObserver = new IntersectionObserver(([entry]) => {
            visible = entry.isIntersecting;
            if (visible) requestFrame();
          });
          visibilityObserver.observe(host);
        }

        const surfaces = new Map<Mesh, Material | Material[]>();
        const wire = new THREE.MeshBasicMaterial({
          color: 0x67e8f9,
          wireframe: true,
          toneMapped: false,
          side: THREE.DoubleSide,
        });

        const applyWireframe = (enabled: boolean) => {
          surfaces.forEach((material, mesh) => {
            mesh.material = enabled ? wire : material;
          });
          requestFrame();
        };

        liveControlsRef.current = {
          setWireframe: applyWireframe,
          setAutoRotate: (enabled: boolean) => {
            controls.autoRotate = enabled;
            requestFrame();
          },
          resetView: () => {
            camera.position.copy(initialCamPos);
            controls.target.copy(initialTarget);
            controls.update();
            requestFrame();
          },
        };

        const manager = new THREE.LoadingManager();
        if (embeddedOnly) {
          manager.setURLModifier((request) => {
            if (request === url || /^(blob:|data:)/.test(request)) return request;
            throw new Error('Preview requires a self-contained glTF file');
          });
        }
        const loader = new GLTFLoader(manager);
        loader.setCrossOrigin('anonymous');
        loader.load(
          url,
          (gltf) => {
            if (disposed) return;
            const root = gltf.scene;
            const box = new THREE.Box3().setFromObject(root);
            if (box.isEmpty()) {
              setStatus('error');
              setErrorMessage({
                en: 'This scene has no visible geometry.',
                zh: '这个场景没有可显示的几何体。',
              });
              return;
            }
            const size = box.getSize(new THREE.Vector3());
            const center = box.getCenter(new THREE.Vector3());
            const maxDim = Math.max(size.x, size.y, size.z, 0.001);

            // Center horizontally and rest base cleanly on studio grid y=0
            root.position.sub(new THREE.Vector3(center.x, box.min.y, center.z));
            scene.add(root);

            root.traverse((obj) => {
              if (obj instanceof THREE.Mesh) surfaces.set(obj, obj.material);
            });
            applyWireframe(wireframeRef.current);

            const fovRad = (camera.fov * Math.PI) / 180;
            const dist = (maxDim * 0.825) / (Math.tan(fovRad / 2) * Math.min(1, camera.aspect));
            const targetY = size.y * 0.45;
            camera.near = maxDim / 1000;
            camera.far = Math.max(dist * 20, 500);
            camera.position.set(dist * 0.72, targetY + dist * 0.42, dist * 0.85);
            camera.updateProjectionMatrix();

            controls.target.set(0, targetY, 0);
            controls.update();

            initialCamPos.copy(camera.position);
            initialTarget.copy(controls.target);
            ready = true;
            requestFrame();
            setStatus('ready');
          },
          undefined,
          (loadErr: unknown) => {
            if (disposed) return;
            setStatus('error');
            setErrorMessage(
              embeddedOnly
                ? {
                    en: 'Preview needs a GLB or glTF file with all textures and buffers embedded.',
                    zh: '请使用内嵌全部贴图和数据的 GLB 或 glTF 文件预览。也可以下载到本地查看。',
                  }
                : loadErr instanceof Error
                  ? {
                      en: `Failed to load 3D model: ${loadErr.message}`,
                      zh: `加载 3D 模型失败：${loadErr.message}`,
                    }
                  : {
                      en: 'Failed to load 3D model from artifact storage.',
                      zh: '无法从产物存储加载 3D 模型。',
                    },
            );
          },
        );

        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver((entries) => {
            const entry = entries[0];
            if (!entry || disposed) return;
            const nextW = Math.floor(entry.contentRect.width);
            const nextH = Math.floor(entry.contentRect.height);
            if (!nextW || !nextH) return;
            const scale = Math.min(1, camera.aspect) / Math.min(1, nextW / nextH);
            if (ready && scale !== 1) {
              camera.position.sub(controls.target).multiplyScalar(scale).add(controls.target);
              initialCamPos.sub(initialTarget).multiplyScalar(scale).add(initialTarget);
            }
            camera.aspect = nextW / nextH;
            camera.updateProjectionMatrix();
            renderer.setSize(nextW, nextH);
            requestFrame();
          });
          resizeObserver.observe(containerRef.current);
        }

        cleanupThree = () => {
          if (rafId) window.cancelAnimationFrame(rafId);
          resizeObserver?.disconnect();
          visibilityObserver?.disconnect();
          controls.removeEventListener('change', requestFrame);
          controls.dispose();
          const materials = new Set<Material>();
          surfaces.forEach((original, mesh) => {
            mesh.geometry.dispose();
            if (mesh instanceof THREE.SkinnedMesh) mesh.skeleton.dispose();
            for (const mat of Array.isArray(original) ? original : [original]) materials.add(mat);
          });
          for (const mat of materials) {
            for (const value of Object.values(mat)) {
              if (value instanceof THREE.Texture) value.dispose();
            }
            mat.dispose();
          }
          grid.dispose();
          wire.dispose();
          renderer.dispose();
          if (renderer.domElement.parentNode) {
            renderer.domElement.parentNode.removeChild(renderer.domElement);
          }
        };
      } catch (err: unknown) {
        if (disposed) return;
        setStatus('error');
        setErrorMessage(
          err instanceof Error
            ? { en: err.message, zh: err.message }
            : {
                en: 'Unable to initialize interactive 3D viewport.',
                zh: '无法初始化交互式 3D 视口。',
              },
        );
      }
    })();

    return () => {
      disposed = true;
      liveControlsRef.current = null;
      cleanupThree?.();
    };
  }, [url, embeddedOnly]);

  return (
    <div data-testid="model-3d-viewer" className="w-full space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] font-mono">
        <div className="flex items-center gap-1.5 text-slate-300">
          <Box className="w-3.5 h-3.5 text-cyan-400" />
          <span>{tx('Interactive 3D Viewport', '交互式 3D 视口')}</span>
          {filename && <span className="text-slate-500">· {filename}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            aria-pressed={wireframe}
            onClick={() => setWireframe((v) => !v)}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border transition cursor-pointer ${
              wireframe
                ? 'bg-cyan-400/[0.12] border-cyan-400/70 text-cyan-200'
                : 'bg-white/[0.03] border-white/[0.09] text-slate-300 hover:border-white/[0.16]'
            }`}
          >
            <Grid3X3 className="w-3 h-3" />
            {tx('Wireframe', '线框模式')}
          </button>
          <button
            type="button"
            aria-pressed={autoRotate}
            onClick={() => setAutoRotate((v) => !v)}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border transition cursor-pointer ${
              autoRotate
                ? 'bg-cyan-400/[0.12] border-cyan-400/70 text-cyan-200'
                : 'bg-white/[0.03] border-white/[0.09] text-slate-300 hover:border-white/[0.16]'
            }`}
          >
            <RotateCw className="w-3 h-3" />
            {tx('Auto-Rotate', '自动旋转')}
          </button>
          <button
            type="button"
            onClick={() => liveControlsRef.current?.resetView()}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.07] text-slate-300 transition cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            {tx('Reset View', '重置视角')}
          </button>
        </div>
      </div>

      <div
        className={`relative w-full ${heightClass} rounded-md border border-white/[0.08] bg-[#080A0F] overflow-hidden`}
      >
        <div ref={containerRef} className="w-full h-full" />

        {status === 'loading' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#080A0F]/90 text-xs font-mono text-slate-300">
            <Loader2 className="w-5 h-5 text-cyan-400 animate-spin" />
            <span>{tx('Loading 3D scene...', '正在加载 3D 场景…')}</span>
          </div>
        )}

        {status === 'error' && (
          <div
            data-testid="model-3d-fallback"
            className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center bg-[#080A0F]"
          >
            <AlertTriangle className="w-6 h-6 text-amber-400" />
            <div className="space-y-1 max-w-md">
              <div className="text-xs font-semibold text-white">
                {tx('3D Viewport Unavailable', '3D 视口不可用')}
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                {errorMessage
                  ? tx(errorMessage.en, errorMessage.zh)
                  : tx(
                      'Unable to render this 3D model in the browser.',
                      '无法在浏览器中渲染此 3D 模型。',
                    )}
              </p>
            </div>
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 text-xs font-medium"
            >
              <Download className="w-3.5 h-3.5" />
              {tx('Download 3D File', '下载 3D 文件')}
            </a>
          </div>
        )}

        {status === 'ready' && (
          <div className="pointer-events-none absolute bottom-2.5 left-3 px-2 py-0.5 rounded bg-black/55 border border-white/[0.08] text-[10px] font-mono text-slate-400">
            <span className="hidden sm:inline">
              {tx(
                'Drag to orbit · Scroll to zoom · Right-drag to pan',
                '左键拖动旋转 · 滚轮缩放 · 右键拖动平移',
              )}
            </span>
            <span className="sm:hidden">
              {tx('Drag to orbit · Pinch to zoom', '拖动旋转 · 双指缩放')}
            </span>
          </div>
        )}
      </div>
    </div>
  );
};
