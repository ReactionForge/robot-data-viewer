# -*- coding: utf-8 -*-
"""力回归 PSP。shear 仍用 1×1 全局池化；Fz 可选 3×3 九宫格池化。"""
from __future__ import annotations

from typing import Sequence, Tuple, Union

import torch
import torch.nn as nn
import torch.nn.functional as F
from torchvision.models import ResNet18_Weights, resnet18


class PyramidPoolingBlock(nn.Module):
    def __init__(self, in_ch: int, bin_sizes=(1, 2, 3, 6)):
        super().__init__()
        self.bin_sizes = bin_sizes
        self.proj_convs = nn.ModuleList(
            [nn.Conv2d(in_ch, 512, kernel_size=1) for _ in bin_sizes]
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h, w = x.shape[2], x.shape[3]
        outs = [x]
        for conv, bin_size in zip(self.proj_convs, self.bin_sizes):
            ks = (h // bin_size, w // bin_size)
            pooled = F.avg_pool2d(x, kernel_size=ks, stride=ks)
            pooled = F.relu(conv(pooled), inplace=True)
            outs.append(F.interpolate(pooled, size=(h, w), mode='bilinear', align_corners=False))
        return torch.cat(outs, dim=1)


def _adapt_resnet_input_conv(resnet: nn.Module, in_channels: int) -> None:
    old = resnet.conv1
    new = nn.Conv2d(
        in_channels, old.out_channels,
        kernel_size=old.kernel_size, stride=old.stride, padding=old.padding, bias=False,
    )
    with torch.no_grad():
        if old.weight.shape[1] == in_channels:
            new.weight.copy_(old.weight)
        elif in_channels < old.weight.shape[1]:
            new.weight.copy_(old.weight[:, :in_channels])
        else:
            nn.init.kaiming_normal_(new.weight, mode='fan_out', nonlinearity='relu')
            new.weight[:, :old.weight.shape[1]].copy_(old.weight)
    resnet.conv1 = new


class ResNetEncoder(nn.Module):
    def __init__(self, in_channels: int = 4, pretrained: bool = False):
        super().__init__()
        weights = ResNet18_Weights.IMAGENET1K_V1 if pretrained else None
        backbone = resnet18(weights=weights)
        if in_channels != 3 or not pretrained:
            _adapt_resnet_input_conv(backbone, in_channels)
        self.conv1 = backbone.conv1
        self.bn1 = backbone.bn1
        self.relu = backbone.relu
        self.maxpool = backbone.maxpool
        self.layer1 = backbone.layer1
        self.layer2 = backbone.layer2
        self.layer3 = backbone.layer3

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x = self.relu(self.bn1(self.conv1(x)))
        x = self.maxpool(x)
        x = self.layer1(x)
        x = self.layer2(x)
        x = self.layer3(x)
        return x


def _conv_bn(in_ch: int, out_ch: int) -> nn.Sequential:
    return nn.Sequential(
        nn.Conv2d(in_ch, out_ch, kernel_size=3, padding=1, bias=False),
        nn.BatchNorm2d(out_ch),
    )


def _as_hw(pool_hw: Union[int, Sequence[int]]) -> Tuple[int, int]:
    if isinstance(pool_hw, int):
        return int(pool_hw), int(pool_hw)
    if len(pool_hw) != 2:
        raise ValueError(f'pool_hw expect int or (h,w), got {pool_hw}')
    return int(pool_hw[0]), int(pool_hw[1])


class ForcePSPNet(nn.Module):
    """输入 (B,C,H,W) → 输出 (B,num_force_outputs) sigmoid。

    pool_hw=(1,1)：全局平均池化（shear / 原 Fz）
    pool_hw=(3,3)：九宫格平均池化 → flatten 288 → Linear（仅 Fz 实验）
    """

    def __init__(
        self,
        in_channels: int = 4,
        num_force_outputs: int = 2,
        bin_sizes=(1, 2, 3, 6),
        pretrained_backbone: bool = False,
        pool_hw: Union[int, Sequence[int]] = 1,
    ):
        super().__init__()
        self.encoder = ResNetEncoder(in_channels=in_channels, pretrained=pretrained_backbone)
        self.ppm = PyramidPoolingBlock(256, bin_sizes=bin_sizes)
        psp_out = 256 + len(bin_sizes) * 512
        chs = (psp_out, 256, 128, 64, 32)
        self.reg_convs = nn.ModuleList([_conv_bn(i, o) for i, o in zip(chs[:-1], chs[1:])])
        ph, pw = _as_hw(pool_hw)
        self.pool_hw = (ph, pw)
        self.force_pool = nn.AdaptiveAvgPool2d((ph, pw))
        self.num_force_outputs = int(num_force_outputs)
        self.force_head = nn.Linear(32 * ph * pw, self.num_force_outputs)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x = self.ppm(self.encoder(x))
        for conv in self.reg_convs:
            x = F.relu(conv(x), inplace=True)
            x = F.interpolate(x, scale_factor=2, mode='bilinear', align_corners=False)
        logits = self.force_head(self.force_pool(x).flatten(1))
        return torch.sigmoid(logits)
