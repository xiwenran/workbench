"""图片导出的尺寸与角点换算；由原批处理路径共享，不依赖 Qt。"""
from typing import List, Optional, Tuple


def scaled_size_for_width(source_size: Tuple[int, int], target_width: int) -> Optional[Tuple[int, int]]:
    if target_width <= 0:
        return None
    source_w, source_h = source_size
    if source_w <= 0 or source_h <= 0:
        return None
    return target_width, max(1, round(target_width * source_h / source_w))


def scale_points_for_size(points: List[List[float]], source_size: Tuple[int, int],
                          target_size: Tuple[int, int]) -> List[List[float]]:
    source_w, source_h = source_size
    target_w, target_h = target_size
    if source_w <= 0 or source_h <= 0:
        return points
    scale_x, scale_y = target_w / source_w, target_h / source_h
    return [[point[0] * scale_x, point[1] * scale_y] for point in points]
