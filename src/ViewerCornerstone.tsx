import { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import { Paper, Text, Badge, ScrollArea, Group, Stack, Collapse, ActionIcon, Box, SegmentedControl } from '@mantine/core';
import { IconChevronDown, IconChevronRight, IconLayoutColumns, IconSquare } from '@tabler/icons-react';

import { DEFAULT_OVERLAYS } from './overlays';
import type { ViewerLayout, ViewerProps, ViewerSeries } from './types';
import ViewerPane, { SERIES_DRAG_TYPE } from './ViewerPane';
import type { DisplayedSeries, ViewerPaneHandle } from './ViewerPane';
import classes from './viewer.module.css';

type PaneId = 0 | 1;
const PANE_IDS: PaneId[] = [0, 1];
const PANE_LABELS: Record<PaneId, string> = { 0: 'L', 1: 'R' };

const otherPane = (paneId: PaneId): PaneId => (paneId === 0 ? 1 : 0);

export default function ViewerCornerstone({
    studies,
    dataSource,
    onError,
    initCornerstone = true,
    overlays = DEFAULT_OVERLAYS,
    onSeriesDisplayed,
    onMetadataViewed,
    enableSplitView = true,
    defaultLayout = 'single',
}: ViewerProps) {
    const [seriesThumbnails, setSeriesThumbnails] = useState<Record<string, string>>({});
    const [loadingThumbnails, setLoadingThumbnails] = useState<Record<string, boolean>>({});
    const [expandedStudies, setExpandedStudies] = useState<Record<string, boolean>>({});
    const [layout, setLayout] = useState<ViewerLayout>(enableSplitView ? defaultLayout : 'single');
    const [activePaneId, setActivePaneId] = useState<PaneId>(0);
    const [displayedByPane, setDisplayedByPane] = useState<Partial<Record<PaneId, DisplayedSeries>>>({});

    const thumbnailUrlsRef = useRef<Set<string>>(new Set());
    const paneRefs = useRef<Partial<Record<PaneId, ViewerPaneHandle | null>>>({});

    const isSplit = layout === 'split';
    const visiblePaneIds = isSplit ? PANE_IDS : [activePaneId];

    const handleError = useCallback(
        (error: unknown) => {
            if (onError) {
                onError(error);
            } else {
                console.error(error);
            }
        },
        [onError],
    );

    const seriesById = useMemo(
        () => new Map(studies.flatMap((study) => study.series).map((series) => [series.id, series])),
        [studies],
    );

    // Initialize all studies as expanded by default
    useEffect(() => {
        const initialExpanded = studies.reduce(
            (acc, study) => {
                acc[study.id] = true;
                return acc;
            },
            {} as Record<string, boolean>,
        );
        setExpandedStudies(initialExpanded);
    }, [studies]);

    const toggleStudy = (studyId: string) => {
        setExpandedStudies((prev) => ({
            ...prev,
            [studyId]: !prev[studyId],
        }));
    };

    const downloadThumbnail = useCallback(
        async (series: ViewerSeries): Promise<void> => {
            if (!dataSource.getThumbnailUrl) {
                return;
            }
            setLoadingThumbnails((prev) => ({ ...prev, [series.id]: true }));
            try {
                const url = await dataSource.getThumbnailUrl(series);
                if (url) {
                    thumbnailUrlsRef.current.add(url);
                    setSeriesThumbnails((prev) => ({ ...prev, [series.id]: url }));
                }
            } catch (error) {
                console.error(`Error downloading thumbnail for series ${series.id}:`, error);
            } finally {
                setLoadingThumbnails((prev) => ({ ...prev, [series.id]: false }));
            }
        },
        [dataSource],
    );

    // Download thumbnails whenever the study/series set changes.
    useEffect(() => {
        const downloadPromises = studies.flatMap((study) => study.series.map((series) => downloadThumbnail(series)));
        Promise.all(downloadPromises);
    }, [studies, downloadThumbnail]);

    // Revoke thumbnail object URLs on unmount to avoid leaks.
    useEffect(() => {
        const urls = thumbnailUrlsRef.current;
        return () => {
            urls.forEach((url) => URL.revokeObjectURL(url));
            urls.clear();
        };
    }, []);

    const loadSeriesIntoPane = (paneId: PaneId, series: ViewerSeries) => {
        setActivePaneId(paneId);
        paneRefs.current[paneId]?.loadSeries(series);
    };

    const handleSeriesDropped = (paneId: PaneId, seriesId: string) => {
        const series = seriesById.get(seriesId);
        if (series) {
            loadSeriesIntoPane(paneId, series);
        }
    };

    // Collapsing keeps the active pane (the other unmounts and frees its images);
    // expanding opens an empty pane and makes it active so the next series
    // selection lands there.
    const changeLayout = (nextLayout: ViewerLayout) => {
        if (nextLayout === layout) return;
        const hiddenOrNewPane = otherPane(activePaneId);
        setDisplayedByPane((prev) => ({ ...prev, [hiddenOrNewPane]: undefined }));
        if (nextLayout === 'split') {
            setActivePaneId(hiddenOrNewPane);
        }
        setLayout(nextLayout);
    };

    const panesShowingSeries = (seriesId: string) =>
        visiblePaneIds.filter((paneId) => displayedByPane[paneId]?.seriesId === seriesId);

    return (
        <div className={classes.root}>
            {/* Series Thumbnails Sidebar */}
            {studies.length > 0 && (
                <Paper w={200} p="xs" mr="xs" bg="gray.0" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {enableSplitView && (
                        <SegmentedControl
                            fullWidth
                            size="xs"
                            value={layout}
                            onChange={(value) => changeLayout(value as ViewerLayout)}
                            data={[
                                {
                                    value: 'single',
                                    label: (
                                        <Group gap={4} justify="center" wrap="nowrap">
                                            <IconSquare size={14} />
                                            <span>1 pane</span>
                                        </Group>
                                    ),
                                },
                                {
                                    value: 'split',
                                    label: (
                                        <Group gap={4} justify="center" wrap="nowrap">
                                            <IconLayoutColumns size={14} />
                                            <span>2 panes</span>
                                        </Group>
                                    ),
                                },
                            ]}
                            aria-label="Viewer layout"
                        />
                    )}
                    {isSplit && (
                        <Text size="xs" c="dimmed">
                            Click a series to load it into the highlighted pane, or drag it onto either pane.
                        </Text>
                    )}
                    <ScrollArea style={{ flex: 1, minHeight: 0 }}>
                        <Stack gap="xs">
                            {studies.map((study) => (
                                <div key={study.id}>
                                    {/* Study Header */}
                                    <Paper
                                        withBorder
                                        p="xs"
                                        bg="white"
                                        className={classes.studyHeader}
                                        onClick={() => toggleStudy(study.id)}
                                    >
                                        <Group justify="space-between" align="center">
                                            <div>
                                                <Text size="sm" fw={500}>
                                                    {study.study_description || `Study ${study.study_name || 'N/A'}`}
                                                </Text>
                                                <Text size="xs" c="dimmed">
                                                    {study.series.length} series
                                                </Text>
                                            </div>
                                            <ActionIcon variant="subtle" size="sm">
                                                {expandedStudies[study.id] ? (
                                                    <IconChevronDown size={16} />
                                                ) : (
                                                    <IconChevronRight size={16} />
                                                )}
                                            </ActionIcon>
                                        </Group>
                                    </Paper>

                                    {/* Series Thumbnails */}
                                    <Collapse in={expandedStudies[study.id]}>
                                        <Stack gap="xs" mt="xs">
                                            {study.series.map((series) => {
                                                const showingPanes = panesShowingSeries(series.id);
                                                const isDisplayed = showingPanes.length > 0;
                                                const isMultiFrame = showingPanes.some(
                                                    (paneId) => displayedByPane[paneId]?.isMultiFrame,
                                                );
                                                return (
                                                    <Paper
                                                        key={series.id}
                                                        withBorder
                                                        p="xs"
                                                        className={classes.seriesCard}
                                                        bg={isDisplayed ? 'blue.1' : 'white'}
                                                        style={
                                                            isDisplayed
                                                                ? { borderColor: 'var(--mantine-color-blue-5)', borderWidth: 2 }
                                                                : undefined
                                                        }
                                                        draggable
                                                        onDragStart={(e) => {
                                                            e.dataTransfer.setData(SERIES_DRAG_TYPE, series.id);
                                                            e.dataTransfer.effectAllowed = 'copy';
                                                        }}
                                                        onClick={() => loadSeriesIntoPane(activePaneId, series)}
                                                    >
                                                        <Stack gap="xs" align="center">
                                                            {/* Thumbnail */}
                                                            <div className={classes.thumbnailBox}>
                                                                {loadingThumbnails[series.id] ? (
                                                                    <Text size="xs" c="gray.5">
                                                                        Loading...
                                                                    </Text>
                                                                ) : seriesThumbnails[series.id] ? (
                                                                    <img
                                                                        src={seriesThumbnails[series.id]}
                                                                        alt={`Series ${series.series_number || 'N/A'}`}
                                                                        className={classes.thumbnailImg}
                                                                        width={128}
                                                                        height={128}
                                                                        draggable={false}
                                                                    />
                                                                ) : (
                                                                    <Text size="xs" ta="center" c="gray.5">
                                                                        No Preview
                                                                    </Text>
                                                                )}
                                                            </div>

                                                            {/* Series Info */}
                                                            <Box ta="center">
                                                                <Text size="xs" fw={500} maw={120}>
                                                                    {series.series_description ||
                                                                        `Series ${series.series_number || 'N/A'}`}
                                                                </Text>
                                                                <Group gap="xs" justify="center">
                                                                    <Badge size="xs" variant="outline">
                                                                        {series.modality}
                                                                    </Badge>
                                                                    <Text size="xs" c="dimmed">
                                                                        {series.instance_count} slices
                                                                    </Text>
                                                                    {isMultiFrame && (
                                                                        <Badge size="xs" variant="filled" color="blue">
                                                                            Multi-frame
                                                                        </Badge>
                                                                    )}
                                                                    {isSplit &&
                                                                        showingPanes.map((paneId) => (
                                                                            <Badge
                                                                                key={paneId}
                                                                                size="xs"
                                                                                circle
                                                                                variant={
                                                                                    paneId === activePaneId ? 'filled' : 'light'
                                                                                }
                                                                                aria-label={`Shown in ${paneId === 0 ? 'left' : 'right'} pane`}
                                                                            >
                                                                                {PANE_LABELS[paneId]}
                                                                            </Badge>
                                                                        ))}
                                                                </Group>
                                                            </Box>
                                                        </Stack>
                                                    </Paper>
                                                );
                                            })}
                                        </Stack>
                                    </Collapse>
                                </div>
                            ))}
                        </Stack>
                    </ScrollArea>
                </Paper>
            )}

            {/* Viewer panes */}
            <div className={classes.paneContainer}>
                {visiblePaneIds.map((paneId) => (
                    <ViewerPane
                        key={paneId}
                        ref={(handle) => {
                            paneRefs.current[paneId] = handle;
                        }}
                        dataSource={dataSource}
                        onError={handleError}
                        initCornerstone={initCornerstone}
                        overlays={overlays}
                        showActiveState={isSplit}
                        isActive={paneId === activePaneId}
                        onActivate={() => setActivePaneId(paneId)}
                        onSeriesDropped={(seriesId) => handleSeriesDropped(paneId, seriesId)}
                        onDisplayedSeriesChange={(displayed) =>
                            setDisplayedByPane((prev) => ({ ...prev, [paneId]: displayed }))
                        }
                        onSeriesDisplayed={onSeriesDisplayed}
                        onMetadataViewed={onMetadataViewed}
                    />
                ))}
            </div>
        </div>
    );
}
