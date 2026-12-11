import pathlib,sys
path=pathlib.Path(sys.argv[1])
content=path.read_text()
start=content.index("    if (!managed) throw std::runtime_error(\"Live worker needs CUDA concurrent managed memory\");")
end=content.index("    live_message({{\"event\", \"ready\"}",start)
initial=content[start:end]
new="""    // WSL does not support concurrent managed-memory prefetch. NVFP4 can keep
    // both compressed models resident, so use device allocations in that mode.
    if (!managed && (args.backbone_math != 5 || args.refiner_cache != 3))
        throw std::runtime_error("Device-resident live mode requires NVFP4 for both models");
    std::optional<h3::CudaWeightSet> backbone_weights;
    if (managed) backbone_weights.emplace();
    auto denoiser = handle(vidu_backbone_open_with_attention(args.root.c_str(), args.backbone_math), vidu_backbone_close, true);
    if (backbone_weights) {
        backbone_weights->finish_allocation();
        backbone_weights->prefetch(cudaCpuDeviceId);
    }
    std::optional<h3::CudaWeightSet> refiner_weights;
    if (managed) refiner_weights.emplace();
    auto refinement = open_refinement(args, bundle, setup);
    if (refiner_weights) {
        refiner_weights->finish_allocation();
        refiner_weights->prefetch(cudaCpuDeviceId);
    }
    const int live_scale = args.nanovsr.empty() ? 1 : args.sr_scale;
    std::optional<vidu::NanoVsr> upscaler;
    if (!args.nanovsr.empty()) upscaler.emplace(args.nanovsr);
    if (backbone_weights) backbone_weights->prefetch(device);
"""
tail=content[end:]
for kind in ("backbone","refiner"):
    tail=tail.replace(f"{kind}_weights.prefetch(", f"if ({kind}_weights) {kind}_weights->prefetch(")
path.write_text(content[:start]+new+tail, newline="\n")
print("Added NVFP4 GPU-resident live path for WSL")
