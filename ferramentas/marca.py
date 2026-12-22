#!/usr/bin/env python3
"""Põe a marca de água "vzdL0rd" em todas as fotos e vídeos de uma pasta.

Uso:
    python marca.py PASTA                  SUBSTITUI os ficheiros da PASTA pelos com marca
    python marca.py PASTA --dat            igual, mas os vídeos passam a .dat
    python marca.py PASTA --sim            não pede confirmação
    python marca.py ORIGINAIS SAIDA        (modo seguro) copia para SAIDA e não mexe nos originais

Precisa de:  pip install pillow   e   ffmpeg instalado (só para vídeos).
No modo com uma só pasta os originais SÃO APAGADOS. Faz cópia antes!
Os ficheiros já marcados ficam registados em .marcados.txt e nunca levam a marca duas vezes.
"""
import argparse, hashlib, os, shutil, subprocess, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageOps

TEXTO = "vzdL0rd"
FOTOS = {".jpg", ".jpeg", ".png", ".webp"}
VIDEOS = {".mp4", ".mov", ".webm", ".mkv", ".m4v"}
FONTES = [
    "C:/Windows/Fonts/arialbd.ttf", "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/Library/Fonts/Arial Bold.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
]

def achar_fonte():
    return next((f for f in FONTES if os.path.exists(f)), None)

def fonte_pil(tam):
    f = achar_fonte()
    return ImageFont.truetype(f, tam) if f else ImageFont.load_default()

def marcar_foto(src, dst):
    img = ImageOps.exif_transpose(Image.open(src)).convert("RGBA")
    w, h = img.size
    lado = max(w, h)
    # 1) texto repetido na diagonal por toda a imagem (fraco)
    tam = max(18, lado // 18)
    f = fonte_pil(tam)
    bb = f.getbbox(TEXTO); tw, th = bb[2] - bb[0], bb[3] - bb[1]
    passo_x, passo_y = int(tw * 1.9), int(th * 4.2)
    diag = int((w**2 + h**2) ** 0.5) + 2 * passo_x
    camada = Image.new("RGBA", (diag, diag), (0, 0, 0, 0))
    d = ImageDraw.Draw(camada)
    for j, y in enumerate(range(0, diag, passo_y)):
        for x in range(-passo_x, diag, passo_x):
            d.text((x + (passo_x // 2 if j % 2 else 0), y), TEXTO, font=f, fill=(255, 255, 255, 60))
    camada = camada.rotate(30, resample=Image.BICUBIC)
    ox, oy = (diag - w) // 2, (diag - h) // 2
    img = Image.alpha_composite(img, camada.crop((ox, oy, ox + w, oy + h)))
    # 2) marca maior no canto, com sombra para se ler em qualquer fundo
    f2 = fonte_pil(max(24, lado // 12))
    bb = f2.getbbox(TEXTO); tw, th = bb[2] - bb[0], bb[3] - bb[1]
    x, y = w - tw - lado // 40, h - th - lado // 30
    d = ImageDraw.Draw(img)
    d.text((x + 2, y + 2), TEXTO, font=f2, fill=(0, 0, 0, 110))
    d.text((x, y), TEXTO, font=f2, fill=(255, 255, 255, 150))
    out = img.convert("RGB")
    out.save(dst, quality=90)

def esc(p):  # caminho da fonte no formato que o ffmpeg aceita
    return p.replace("\\", "/").replace(":", "\\:")

def marcar_video(src, dst):
    f = achar_fonte()
    ff = f"fontfile='{esc(f)}':" if f else ""
    base = f"text='{TEXTO}':{ff}fontcolor=white@0.6:shadowcolor=black@0.5:shadowx=2:shadowy=2"
    filtro = ",".join([
        # centro, sempre visível e fraca
        f"drawtext={base.replace('0.6','0.22')}:fontsize=min(h/6\\,w/6.5):x=(w-tw)/2:y=(h-th)/2",
        # canto que muda de sítio a cada 4 s (para não a cortarem)
        f"drawtext={base}:fontsize=min(h/14\\,w/10):x=w/30:y=h/30:enable='lt(mod(t,12),4)'",
        f"drawtext={base}:fontsize=min(h/14\\,w/10):x=w-tw-w/30:y=h/30:enable='between(mod(t,12),4,8)'",
        f"drawtext={base}:fontsize=min(h/14\\,w/10):x=w-tw-w/30:y=h-th-h/30:enable='gte(mod(t,12),8)'",
    ])
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), "-vf", filtro,
           "-c:v", "libx264", "-crf", "23", "-preset", "medium", "-c:a", "copy",
           "-metadata", "comment=vzdL0rd-wm1",
           "-movflags", "+faststart", "-f", "mp4", str(dst)]
    subprocess.run(cmd, check=True)

def sha(p):
    h = hashlib.sha1()
    with open(p, "rb") as fh:
        for bloco in iter(lambda: fh.read(1 << 20), b""):
            h.update(bloco)
    return h.hexdigest()

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("origem"); ap.add_argument("saida", nargs="?")
    ap.add_argument("--dat", action="store_true", help="grava os vídeos com extensão .dat")
    ap.add_argument("--sim", action="store_true", help="não pedir confirmação ao substituir")
    a = ap.parse_args()
    origem = Path(a.origem)
    inplace = a.saida is None
    saida = origem if inplace else Path(a.saida)
    if not origem.is_dir():
        sys.exit(f"Pasta não encontrada: {origem}")
    if inplace and not a.sim:
        print(f"ATENÇÃO: vou SUBSTITUIR os ficheiros em '{origem}' pelos com marca de água.")
        print("Os originais ficam perdidos. Faz uma cópia antes se ainda não fizeste.")
        if input("Escreve SIM para continuar: ").strip() != "SIM":
            sys.exit("Cancelado, não foi alterado nada.")
    registo = origem / ".marcados.txt"
    feitos = set(registo.read_text().split()) if registo.exists() else set()
    tem_ffmpeg = shutil.which("ffmpeg") is not None
    n = 0
    for f in sorted(origem.rglob("*")):
        if not f.is_file() or f.name.startswith("__tmp__") or f.name == ".marcados.txt":
            continue
        ext = f.suffix.lower()
        if ext in FOTOS:
            dst = (saida / f.relative_to(origem)).with_suffix(".jpg")
        elif ext in VIDEOS:
            if not tem_ffmpeg:
                print("AVISO: ffmpeg não encontrado, a saltar", f); continue
            dst = (saida / f.relative_to(origem)).with_suffix(".dat" if a.dat else ".mp4")
        else:
            continue
        if inplace:
            if sha(f) in feitos:
                print("já marcado, a saltar", f); continue
            if dst != f and dst.exists():
                print("AVISO: já existe", dst, "- a saltar", f); continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        tmp = dst.with_name("__tmp__" + dst.stem + (".jpg" if ext in FOTOS else ".mp4"))
        try:
            (marcar_foto if ext in FOTOS else marcar_video)(f, tmp)
            os.replace(tmp, dst)
            if inplace:
                if f != dst: f.unlink()
                feitos.add(sha(dst))
                registo.write_text("\n".join(sorted(feitos)))
            n += 1
            print("ok ", dst)
        except Exception as e:
            if tmp.exists(): tmp.unlink()
            print("ERRO", f, e)
    print(f"\nFeito: {n} ficheiros em {saida}")

if __name__ == "__main__":
    main()
