import { useResizeDetector } from 'react-resize-detector';
import { forwardRef, useEffect, useState, useRef, useCallback, useId, useImperativeHandle } from 'react';
import type { DragEvent } from 'react';
import { Progress, Paper, Text, Badge, ScrollArea, Group, Slider, Tabs, Box } from '@mantine/core';
import { IconPhoto } from '@tabler/icons-react';
import { DataSet, parseDicom } from 'dicom-parser';

import * as CornerstoneCore from '@cornerstonejs/core';
import { Enums as CornerstoneEnums } from '@cornerstonejs/core';
import type { IStackViewport, IImage } from '@cornerstonejs/core/types';
import dicomLoader from '@cornerstonejs/dicom-image-loader/imageLoader';
import * as cornerstoneTools from '@cornerstonejs/tools';
import { MouseBindings } from '@cornerstonejs/tools/enums';

import DicomMetadataTable from './DicomMetadataTable';
import { ensureCornerstoneInitialized } from './cornerstone';
import type { DicomDataSource } from './dataSource';
import { getAttribute, resolveOverlayItem } from './overlays';
import type { OverlayConfig, OverlayContext, OverlayCorner, OverlayItem, ViewerSeries } from './types';
import classes from './viewer.module.css';

/** dataTransfer type used when dragging a series thumbnail onto a pane. */
export const SERIES_DRAG_TYPE = 'application/x-stjude-dicom-viewer-series';

const OVERLAY_CORNER_CLASS: Record<OverlayCorner, string> = {
    topLeft: classes.overlayTopLeft,
    topRight: classes.overlayTopRight,
    bottomLeft: classes.overlayBottomLeft,
    bottomRight: classes.overlayBottomRight,
};

const isMultiFrameDicom = (dataSet: DataSet): boolean => {
    const numberOfFrames = parseInt(dataSet.string('x00280008')!);
    return numberOfFrames !== undefined && numberOfFrames > 1;
};

/**
 * Release a previously displayed series so viewer memory does not grow without
 * bound. Cornerstone's decoded-image cache and the wadouri fileManager are
 * global singletons that are never freed on their own, so every opened series
 * otherwise stays resident for the page's lifetime (hundreds of MB per series).
 *
 * We remove only THIS series' entries — never `cache.purgeCache()`, which would
 * also evict images belonging to other viewers on the page — and we do NOT
 * reset the fileManager counter: reusing indices would collide with any
 * residual cache entries (the stale-render bug that previously forced us to
 * leak instead of purge).
 */
function releaseSeries(imageIds: string[], fileIndices: number[]): void {
    // removeImageLoadObject exists on the concrete cache but is absent from the
    // exported ICache type, so reach it through a narrow cast.
    const cache = CornerstoneCore.cache as unknown as {
        getImageLoadObject: (imageId: string) => unknown;
        removeImageLoadObject: (imageId: string, options?: { force?: boolean }) => void;
    };
    for (const imageId of imageIds) {
        try {
            if (cache.getImageLoadObject(imageId)) {
                cache.removeImageLoadObject(imageId, { force: true });
            }
        } catch {
            // Already evicted — safe to ignore.
        }
    }
    for (const index of fileIndices) {
        try {
            dicomLoader.wadouri.fileManager.remove(index);
        } catch {
            // Already removed — safe to ignore.
        }
    }
}

/** Parse the numeric fileManager index out of a `dicomfile:<n>` image id. */
const fileIndexOf = (baseImageId: string): number => Number(baseImageId.split(':')[1]);

interface WLPreset {
    key: string;
    name: string;
    windowWidth: number;
    windowCenter: number;
}

const WL_PRESETS: WLPreset[] = [
    { key: '1', name: 'Soft tissue', windowWidth: 400, windowCenter: 40 },
    { key: '2', name: 'Lung', windowWidth: 1500, windowCenter: -600 },
    { key: '3', name: 'Bone', windowWidth: 1800, windowCenter: 400 },
];

const voiRangeFromWindowLevel = (windowWidth: number, windowCenter: number) => ({
    lower: windowCenter - windowWidth / 2,
    upper: windowCenter + windowWidth / 2,
});

const windowLevelFromVoiRange = ({ lower, upper }: { lower: number; upper: number }) => ({
    windowWidth: upper - lower,
    windowCenter: (upper + lower) / 2,
});

/**
 * Given a base image ID and number of frames, generates an array of image IDs for each frame.
 * These IDs are used to reference the individual frames within the cornerstone WADO URI image
 * loader.
 */
const createMultiFrameImageIds = (baseImageId: string, numberOfFrames: number): string[] => {
    const imageIds: string[] = [];
    if (numberOfFrames === 1) {
        imageIds.push(`${baseImageId}`);
        return imageIds;
    }

    for (let frame = 0; frame < numberOfFrames; frame++) {
        const frameImageId = `${baseImageId}?frame=${frame + 1}`;
        imageIds.push(frameImageId);
    }

    return imageIds;
};

export interface DisplayedSeries {
    seriesId: string;
    isMultiFrame: boolean;
}

export interface ViewerPaneHandle {
    loadSeries: (series: ViewerSeries) => void;
}

export interface ViewerPaneProps {
    dataSource: DicomDataSource;
    onError: (error: unknown) => void;
    initCornerstone: boolean;
    overlays: OverlayConfig;
    /** Draw the active/inactive frame around the pane (only meaningful with several panes). */
    showActiveState: boolean;
    isActive: boolean;
    onActivate: () => void;
    onSeriesDropped: (seriesId: string) => void;
    onDisplayedSeriesChange: (displayed: DisplayedSeries) => void;
    onSeriesDisplayed?: (seriesId: string) => void;
    onMetadataViewed?: (seriesId: string) => void;
}

/**
 * A single Cornerstone stack viewport with its own rendering engine, slice slider,
 * overlays and metadata tab. Several panes can be mounted side by side; each one
 * owns (and releases) only the images of the series it is displaying.
 */
const ViewerPane = forwardRef<ViewerPaneHandle, ViewerPaneProps>(function ViewerPane(
    {
        dataSource,
        onError,
        initCornerstone,
        overlays,
        showActiveState,
        isActive,
        onActivate,
        onSeriesDropped,
        onDisplayedSeriesChange,
        onSeriesDisplayed,
        onMetadataViewed,
    },
    ref,
) {
    const [currentSeries, setCurrentSeries] = useState<ViewerSeries | null>(null);
    const [loadProgress, setLoadProgress] = useState(0);
    const [loadInProgress, setLoadInProgress] = useState(false);
    const [currentSliceIndex, setCurrentSliceIndex] = useState(0);
    const [canDisplaySeries, setCanDisplaySeries] = useState(true);
    const [totalSlices, setTotalSlices] = useState(0);
    const [currentDataset, setCurrentDataset] = useState<DataSet | null>(null);
    const [isCurrentSeriesMultiFrame, setIsCurrentSeriesMultiFrame] = useState(false);
    const [multiFrameInfo, setMultiFrameInfo] = useState<{
        totalFiles: number;
        totalFrames: number;
        framesPerFile: Record<string, number>;
    } | null>(null);
    const totalSlicesTracker = useRef(0);
    // Overlay content is resolved from `overlays` config at render time; we only
    // track the raw context inputs (image, frame, modality) here.
    const [currentImage, setCurrentImage] = useState<IImage | null>(null);
    const [currentFrameIndex, setCurrentFrameIndex] = useState(0);
    const [currentModality, setCurrentModality] = useState('');
    const [activeTab, setActiveTab] = useState<'viewer' | 'metadata'>('viewer');
    const [voi, setVoi] = useState<{ windowWidth: number; windowCenter: number } | null>(null);
    const [isDragOver, setIsDragOver] = useState(false);

    const currentSeriesId = currentSeries?.id ?? null;

    const containerRef = useRef<HTMLDivElement>(null);
    // The rendering engine created for this mount. Held in a ref (rather than looked up by ID
    // through Cornerstone's global registry on every call) so viewport access is cheap and
    // never races with mount ordering -- it is simply null until setup runs.
    const renderingEngineRef = useRef<CornerstoneCore.RenderingEngine | null>(null);

    // imageIds (incl. per-frame variants) and fileManager indices of the
    // currently displayed series, tracked so the series can be released from the
    // cache + fileManager when a new one is loaded or the pane unmounts.
    const loadedImageIdsRef = useRef<string[]>([]);
    const loadedFileIndicesRef = useRef<number[]>([]);

    // Concurrency guard for loadSeries. Rapidly clicking series would otherwise
    // run multiple loads at once; their interleaved viewport.setStack() calls and
    // shared cache/fileManager corrupt the stack (slices from other series appear).
    // loadGenRef stamps each request; loadChainRef serializes them so only one
    // runs at a time and only the latest request actually renders.
    const loadGenRef = useRef(0);
    const loadChainRef = useRef<Promise<void>>(Promise.resolve());

    // Unique per-mount Cornerstone identifiers so multiple panes can coexist on one page.
    const instanceId = useId().replace(/:/g, '');
    const renderingEngineId = `re-${instanceId}`;
    const viewportId = `vp-${instanceId}`;
    const toolGroupId = `tg-${instanceId}`;

    const getViewport = useCallback(() => {
        return renderingEngineRef.current?.getViewport(viewportId) as IStackViewport | undefined;
    }, [viewportId]);

    const markSeriesDisplayed = (series: ViewerSeries, isMultiFrame: boolean) => {
        setCurrentSeries(series);
        setIsCurrentSeriesMultiFrame(isMultiFrame);
        onDisplayedSeriesChange({ seriesId: series.id, isMultiFrame });
    };

    // The actual load. Runs serialized via loadSeries(); bails early if a newer
    // request has superseded it so concurrent clicks can't corrupt the stack.
    const loadSeriesImpl = async (series: ViewerSeries, myGen: number): Promise<void> => {
        const superseded = () => myGen !== loadGenRef.current;
        if (superseded()) return;
        // NOTE: Interestingly, purging the file manager actually can cause images from previous series to
        // remain rendered in the viewport, presumably due to the internal image IDs being the same. Therefore,
        // DO NOT purge the file manager when loading a new series.
        // dicomLoader.wadouri.fileManager.purge();
        setLoadInProgress(true);
        setLoadProgress(0);

        let instances;
        try {
            const result = await dataSource.loadSeries(series, {
                onProgress: (fraction) => setLoadProgress(fraction === undefined ? 0 : Math.round(fraction * 100)),
            });
            instances = result.instances;
        } catch (error) {
            onError(error);
            return;
        } finally {
            setLoadInProgress(false);
        }
        if (superseded()) return;

        const extracted = await Promise.all(
            instances.map(async (instance) => {
                const fileData = await instance.getBytes();
                const baseImageId = dicomLoader.wadouri.fileManager.add(fileData);
                return { filename: instance.name, fileData, baseImageId };
            }),
        );

        if (extracted.length === 0) {
            markSeriesDisplayed(series, false);
            setCanDisplaySeries(false);
            setTotalSlices(0);
            setCurrentSliceIndex(0);
            return;
        }

        const firstBytes = new Uint8Array(await extracted[0].fileData.arrayBuffer());
        const firstDataSet = parseDicom(firstBytes);
        const hasPixelData = firstDataSet.elements.x7fe00010 !== undefined;
        const numberOfFrames = isMultiFrameDicom(firstDataSet)
            ? parseInt(firstDataSet.string('x00280008')!) || 1
            : 1;

        setCanDisplaySeries(hasPixelData);
        if (!hasPixelData) {
            markSeriesDisplayed(series, false);
            setTotalSlices(1);
            setCurrentSliceIndex(0);
            console.warn('Series has no displayable data');
            return;
        }

        const hasMultiFrame = numberOfFrames > 1;
        const imageIds: string[] = [];
        // NOTE: To work around multi-frame indexing bugs during loading, we still need to load the _first_
        // slice first for each multi-frame instance to prevent the viewer from crashing.
        // See https://github.com/cornerstonejs/cornerstone3D/pull/2260
        const firstFrameIds: string[] = [];
        const framesPerFile: Record<string, number> = {};
        for (const { filename, baseImageId } of extracted) {
            if (hasMultiFrame) {
                const frameImageIds = createMultiFrameImageIds(baseImageId, numberOfFrames);
                firstFrameIds.push(frameImageIds[0]);
                imageIds.push(...frameImageIds);
                framesPerFile[filename] = frameImageIds.length;
            } else {
                imageIds.push(baseImageId);
                framesPerFile[filename] = 1;
            }
        }
        const totalFiles = extracted.length;
        const totalFramesCount = imageIds.length;
        const myFileIndices = extracted.map(({ baseImageId }) => fileIndexOf(baseImageId));

        // A newer series was requested while we were fetching: drop what we added
        // and bail so we never setStack over the newer load.
        if (superseded()) {
            releaseSeries(imageIds, myFileIndices);
            return;
        }

        const renderingEngine = renderingEngineRef.current;
        if (!renderingEngine) {
            console.error('Rendering engine is not initialized');
            releaseSeries(imageIds, myFileIndices);
            return;
        }
        const viewport = renderingEngine.getViewport(viewportId) as IStackViewport;
        await viewport.setStack(imageIds);
        if (superseded()) {
            releaseSeries(imageIds, myFileIndices);
            return;
        }
        viewport.resetProperties();
        viewport.render();

        // Workaround for cornerstone3D #2260: pre-load the first frame of each multi-frame instance.
        // This is the only upfront load we keep; everything else streams lazily via stackContextPrefetch.
        if (firstFrameIds.length > 0) {
            await Promise.all(firstFrameIds.map((imageId) => CornerstoneCore.imageLoader.loadAndCacheImage(imageId)));
        }

        // stackContextPrefetch attaches a STACK_NEW_IMAGE listener + prefetch
        // controller to the element. enable() does NOT dedupe, so calling it on
        // every series switch (without disabling the previous one) stacks
        // duplicate controllers that each keep decoding the stack in the
        // background — escalating worker/WASM/GPU memory with every switch, even
        // after the user stops interacting. Disable any prior controller first
        // so exactly one is ever active on this element.
        cornerstoneTools.utilities.stackContextPrefetch.disable(viewport.element);
        cornerstoneTools.utilities.stackContextPrefetch.enable(viewport.element);

        // The new stack is now displayed, so free the previous series' cache and
        // fileManager entries. Doing this here (rather than before load) means we
        // never disturb the images the viewport is actively using.
        releaseSeries(loadedImageIdsRef.current, loadedFileIndicesRef.current);
        loadedImageIdsRef.current = imageIds;
        loadedFileIndicesRef.current = myFileIndices;

        markSeriesDisplayed(series, hasMultiFrame);
        onSeriesDisplayed?.(series.id);
        setTotalSlices(totalFramesCount);
        setCurrentSliceIndex(0);
        setMultiFrameInfo({
            totalFiles,
            totalFrames: totalFramesCount,
            framesPerFile,
        });
    };

    // Public entry point: stamp a generation and serialize onto the load chain so
    // only one loadSeriesImpl runs at a time and only the latest click wins.
    useImperativeHandle(ref, () => ({
        loadSeries: (series: ViewerSeries) => {
            const myGen = ++loadGenRef.current;
            loadChainRef.current = loadChainRef.current.then(
                () => loadSeriesImpl(series, myGen),
                () => loadSeriesImpl(series, myGen),
            );
        },
    }));

    // This tracking ref is required due to how React caches event handlers. Certain events
    // (notably, drag events) will not grab the latest version of an event handler callback,
    // and thus we need to supply refs to these callbacks rather than rely on the update
    // mechanisms of `useCallback`. See
    // https://github.com/mantinedev/mantine/issues/7620#issuecomment-2778292861
    useEffect(() => {
        totalSlicesTracker.current = totalSlices;
    }, [totalSlices]);

    const handleSliderChange = useCallback(
        async (value: number) => {
            const viewport = getViewport();
            if (!viewport) {
                console.error('Viewport reference is not set');
                return;
            }

            const imageIds: string[] = viewport.getImageIds();
            if (imageIds && imageIds.length > 0) {
                // Use the actual number of images from the viewport to ensure consistency
                const actualTotalSlices = imageIds.length;
                const targetIndex = Math.floor((value / 100) * (actualTotalSlices - 1));
                await viewport.setImageIdIndex(targetIndex);
                setCurrentSliceIndex(targetIndex);
            }
        },
        [getViewport],
    );

    useEffect(() => {
        const fetchMetadataForCurrentSlice = () => {
            const viewport = getViewport();
            if (!viewport || totalSlices === 0) return;

            try {
                const image = viewport.getCornerstoneImage() as IImage & { data: DataSet };
                const ds = image.data as DataSet;

                // For multi-frame images, extract the 0-based frame index from the image id.
                const currentImageId = viewport.getCurrentImageId();
                const frameMatch = currentImageId?.match(/frame=(\d+)/);
                const frameIndex = frameMatch ? parseInt(frameMatch[1], 10) - 1 : 0;

                setCurrentImage(image);
                setCurrentFrameIndex(frameIndex);
                setCurrentModality(ds.string('x00080060') || '');
                setCurrentDataset(ds);
            } catch (error) {
                console.warn('Error fetching metadata for current slice:', error);
                setCurrentImage(null);
            }
            // NOTE: currentSliceIndex and currentSeriesId are implicit dependencies of `viewport.getCornerstoneImage()`
            // in that when they change, it indicates the cornerstone image has changed and metadata must be re-fetched.
        };
        fetchMetadataForCurrentSlice();
    }, [currentSliceIndex, totalSlices, currentSeriesId, getViewport]);

    // Report when the user opens the Metadata tab for the current series so the
    // host can track that the series was reviewed as images AND metadata.
    useEffect(() => {
        if (activeTab === 'metadata' && currentSeriesId) {
            onMetadataViewed?.(currentSeriesId);
        }
    }, [activeTab, currentSeriesId, onMetadataViewed]);

    useEffect(() => {
        const viewport = getViewport();
        if (!viewport || totalSlices === 0) {
            return;
        }

        const handleImageChange = () => {
            const currentIndex = viewport!.getCurrentImageIdIndex() || 0;
            setCurrentSliceIndex(currentIndex);
        };

        const handleVoiModified = (e: Event) => {
            const range = (e as CustomEvent<{ range?: { lower: number; upper: number } }>).detail?.range;
            if (!range) return;
            setVoi(windowLevelFromVoiRange(range));
        };

        // Add event listener for image changes on the element
        const element = viewport!.element;
        element.addEventListener('CORNERSTONE_IMAGE_RENDERED', handleImageChange);
        element.addEventListener(CornerstoneEnums.Events.VOI_MODIFIED, handleVoiModified);

        return () => {
            element.removeEventListener('CORNERSTONE_IMAGE_RENDERED', handleImageChange);
            element.removeEventListener(CornerstoneEnums.Events.VOI_MODIFIED, handleVoiModified);
        };
    }, [totalSlices, getViewport]);

    useEffect(() => {
        const run = async () => {
            if (!containerRef.current) {
                console.error('Container ref is not set');
                return;
            }
            if (initCornerstone) {
                ensureCornerstoneInitialized();
            }

            const renderingEngine = new CornerstoneCore.RenderingEngine(renderingEngineId);
            renderingEngineRef.current = renderingEngine;
            const viewportInput = {
                viewportId,
                type: CornerstoneCore.Enums.ViewportType.STACK,
                element: containerRef.current,
            };

            renderingEngine.enableElement(viewportInput);

            cornerstoneTools.addTool(cornerstoneTools.StackScrollTool);
            cornerstoneTools.addTool(cornerstoneTools.WindowLevelTool);
            const toolGroup = cornerstoneTools.ToolGroupManager.createToolGroup(toolGroupId);
            if (!toolGroup) {
                console.error('Failed to create tool group');
                return;
            }
            toolGroup.addTool(cornerstoneTools.StackScrollTool.toolName);
            toolGroup.setToolActive(cornerstoneTools.StackScrollTool.toolName, {
                bindings: [{ mouseButton: MouseBindings.Wheel }],
            });
            toolGroup.addTool(cornerstoneTools.WindowLevelTool.toolName);
            toolGroup.setToolActive(cornerstoneTools.WindowLevelTool.toolName, {
                bindings: [{ mouseButton: MouseBindings.Primary }],
            });
            toolGroup.addViewport(viewportId, renderingEngineId);
        };
        run();
        return () => {
            // Cleanup function to destroy the rendering engine and tool group
            const renderingEngine = renderingEngineRef.current;
            const element = renderingEngine?.getViewport(viewportId)?.element;
            if (element) {
                cornerstoneTools.utilities.stackContextPrefetch.disable(element);
            }
            renderingEngine?.destroy();
            renderingEngineRef.current = null;
            cornerstoneTools.ToolGroupManager.destroyToolGroup(toolGroupId);
            // Release this pane's cached images + file blobs so they do not
            // outlive the mount.
            releaseSeries(loadedImageIdsRef.current, loadedFileIndicesRef.current);
            loadedImageIdsRef.current = [];
            loadedFileIndicesRef.current = [];
        };
    }, [renderingEngineId, viewportId, toolGroupId, initCornerstone]);

    useResizeDetector({
        targetRef: containerRef,
        onResize: ({ width, height }) => {
            if (width && height) {
                renderingEngineRef.current?.resize();
            }
        },
    });

    useEffect(() => {
        const el = containerRef.current;
        if (!el) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            const preset = WL_PRESETS.find((p) => p.key === e.key);
            if (!preset) return;
            const viewport = getViewport();
            if (!viewport) return;
            viewport.setProperties({
                voiRange: voiRangeFromWindowLevel(preset.windowWidth, preset.windowCenter),
            });
            viewport.render();
            e.preventDefault();
        };
        const handleMouseEnter = () => el.focus({ preventScroll: true });
        // Stop wheel scrolling over the viewport from also scrolling the page.
        // Must be non-passive so preventDefault is honored; this only cancels the
        // default page scroll — Cornerstone's StackScrollTool still receives the
        // event and advances the slice.
        const handleWheel = (e: WheelEvent) => e.preventDefault();
        el.addEventListener('keydown', handleKeyDown);
        el.addEventListener('mouseenter', handleMouseEnter);
        el.addEventListener('wheel', handleWheel, { passive: false });
        return () => {
            el.removeEventListener('keydown', handleKeyDown);
            el.removeEventListener('mouseenter', handleMouseEnter);
            el.removeEventListener('wheel', handleWheel);
        };
    }, [getViewport]);

    const isSeriesDrag = (e: DragEvent) => e.dataTransfer.types.includes(SERIES_DRAG_TYPE);

    const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
        if (!isSeriesDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setIsDragOver(true);
    };

    const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setIsDragOver(false);
        }
    };

    const handleDrop = (e: DragEvent<HTMLDivElement>) => {
        setIsDragOver(false);
        const seriesId = e.dataTransfer.getData(SERIES_DRAG_TYPE);
        if (!seriesId) return;
        e.preventDefault();
        onSeriesDropped(seriesId);
    };

    const placeholder = (title: string, description: string) => (
        <div className={classes.placeholder}>
            <Box ta="center">
                <IconPhoto size={64} color="var(--mantine-color-gray-5)" style={{ display: 'block', margin: '0 auto 16px' }} />
                <Text size="lg" fw={500} mb="xs" c="gray.6">
                    {title}
                </Text>
                <Text size="sm" c="gray.5">
                    {description}
                </Text>
            </Box>
        </div>
    );

    let placeholderMessage;
    if (!canDisplaySeries) {
        placeholderMessage = placeholder('Cannot Display Series', 'Selected series does not have displayable pixel data');
    } else if (!currentSeriesId && !loadInProgress) {
        placeholderMessage = placeholder(
            'No Series Selected',
            'Select a series from the sidebar, or drag one here, to view DICOM images',
        );
    }

    // Resolve the configured overlays for the currently displayed image. Each corner
    // becomes an absolutely-positioned stack of "label: value" lines; items with no
    // value or a non-matching modality are omitted.
    const renderOverlays = () => {
        if (totalSlices === 0 || !currentImage || !currentDataset) return null;
        const ctx: OverlayContext = {
            dataset: currentDataset,
            image: currentImage,
            frameIndex: currentFrameIndex,
            isMultiFrame: isCurrentSeriesMultiFrame,
            imageCount: totalSlices,
            modality: currentModality,
            voi,
            getAttribute: (keywordOrTag) => getAttribute(currentDataset, keywordOrTag),
        };
        return (Object.keys(OVERLAY_CORNER_CLASS) as OverlayCorner[]).map((corner) => {
            const lines = (overlays[corner] ?? [])
                .map((item) => ({ item, value: resolveOverlayItem(item, ctx) }))
                .filter((entry): entry is { item: OverlayItem; value: string } => entry.value !== null);
            if (lines.length === 0) return null;
            return (
                <div key={corner} className={OVERLAY_CORNER_CLASS[corner]}>
                    <div className={classes.overlayStack}>
                        {lines.map(({ item, value }, index) => (
                            <div key={index}>
                                {item.label ? (
                                    <>
                                        <strong>{item.label}:</strong> {value}
                                    </>
                                ) : (
                                    value
                                )}
                            </div>
                        ))}
                    </div>
                </div>
            );
        });
    };

    const paneClassName = [
        classes.pane,
        showActiveState && (isActive ? classes.paneActive : classes.paneInactive),
        isDragOver && classes.paneDropTarget,
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <div
            className={paneClassName}
            data-active={isActive || undefined}
            onPointerDownCapture={onActivate}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            {loadInProgress ? <Progress value={loadProgress} size="md" radius="md" m="md" /> : null}

            <Tabs
                variant="pills"
                defaultValue="viewer"
                style={{ display: 'flex', flex: 1, flexDirection: 'column', minHeight: 0 }}
                value={activeTab}
                onChange={(value) => setActiveTab(value as 'viewer' | 'metadata')}
                classNames={{ tab: classes.tab }}
            >
                <Tabs.List style={{ gap: 4 }}>
                    <Tabs.Tab value="viewer">Viewer</Tabs.Tab>
                    <Tabs.Tab value="metadata">Metadata</Tabs.Tab>
                </Tabs.List>
                <Tabs.Panel value="viewer" style={{ position: 'relative', display: 'flex', height: '100%', minHeight: 0 }}>
                    <div ref={containerRef} tabIndex={0} className={classes.viewport} />
                    {placeholderMessage}

                    {/* DICOM Metadata Overlays (configured via the `overlays` prop) */}
                    {renderOverlays()}
                </Tabs.Panel>
                <Tabs.Panel
                    value="metadata"
                    style={{ position: 'relative', display: 'flex', flex: 1, flexDirection: 'column', overflow: 'hidden' }}
                >
                    <ScrollArea style={{ height: 0, flex: 1 }}>
                        {currentDataset && <DicomMetadataTable ds={currentDataset} visible={activeTab === 'metadata'} />}
                    </ScrollArea>
                </Tabs.Panel>
            </Tabs>

            {/* Slice Slider - Horizontal at bottom */}
            {totalSlices > 0 && (
                <Group justify="center" py="sm" px="md" bg="gray.1" style={{ flexShrink: 0 }}>
                    <Slider
                        size="md"
                        color="blue.6"
                        value={totalSlices > 1 ? (currentSliceIndex / (totalSlices - 1)) * 100 : 0}
                        onChange={handleSliderChange}
                        min={0}
                        max={100}
                        step={totalSlices > 1 ? 100 / (totalSlices - 1) : 1}
                        label={(value) => `${Math.round((value / 100) * (totalSlices - 1)) + 1}/${totalSlices}`}
                        classNames={{
                            root: classes.sliderRoot,
                            track: classes.sliderTrack,
                            bar: classes.sliderBar,
                            thumb: classes.sliderThumb,
                        }}
                    />
                </Group>
            )}

            {/* Current Series Info - Below slider */}
            {currentSeries && (
                <Paper p="md" bg="gray.0" style={{ flexShrink: 0 }}>
                    <Group justify="space-between">
                        <div>
                            <Text size="sm" fw={500}>
                                {currentSeries.series_description || `Series ${currentSeries.series_number || 'N/A'}`}
                            </Text>
                            <Text size="xs" c="dimmed">
                                {currentSeries.modality} • {currentSeries.instance_count} instances
                                {isCurrentSeriesMultiFrame && multiFrameInfo && (
                                    <>
                                        {' '}
                                        • Multi-frame ({multiFrameInfo.totalFiles} files, {multiFrameInfo.totalFrames}{' '}
                                        frames)
                                    </>
                                )}
                            </Text>
                        </div>
                        <Group gap="xs">
                            <Badge variant="light">Series {currentSeries.series_number || 'N/A'}</Badge>
                            <Badge variant="outline">{currentSeries.modality}</Badge>
                            {isCurrentSeriesMultiFrame && (
                                <Badge variant="filled" color="blue" size="sm">
                                    Multi-frame
                                </Badge>
                            )}
                        </Group>
                    </Group>
                </Paper>
            )}
        </div>
    );
});

export default ViewerPane;
