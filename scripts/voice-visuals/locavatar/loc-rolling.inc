json rolling_live(const Options& args, const vidu::AvatarMiniBundle& bundle, const Anchors& anchors,
                  const Model& denoiser, const Refinement& refinement, const Model& dac, const Model& speech,
                  const Tensor& caption, const std::function<json()>& next_packet,
                  const std::function<void()>& poll) {
    constexpr int block_samples = sample_rate / 2;
    constexpr int left_samples = 2 * sample_rate;
    const int height = args.height / 32, width = args.width / 32;
    const auto started = Clock::now();
    const auto blank = at::zeros({1, 2, block_samples}, at::kFloat);
    auto read_block = [&]() -> Tensor {
        const auto packet = next_packet();
        if (packet.value("end", false)) return {};
        const auto path = packet.at("pcm").get<std::string>();
        auto raw = at::empty({block_samples, 2}, at::kShort);
        std::ifstream stream(path, std::ios::binary);
        stream.read(reinterpret_cast<char*>(raw.data_ptr<int16_t>()), raw.nbytes());
        if (stream.gcount() != static_cast<std::streamsize>(raw.nbytes()) || stream.peek() != EOF)
            throw std::runtime_error("Rolling input must be exactly 0.5 s of stereo 48 kHz PCM16");
        return raw.transpose(0, 1).unsqueeze(0).to(at::kFloat).contiguous() / 32768.0;
    };
    vidu_backbone_reset(denoiser.get());
    vidu_refiner_reset(refinement.model.get());
    vidu_video_vae_reset(refinement.decoder.get());
    auto noise = handle(vidu_noise_open(args.seed), vidu_noise_close);
    auto anchor = anchors.high;
    auto left = blank.narrow(2, 0, 0);
    auto current = read_block();
    auto future = current.defined() ? read_block() : Tensor{};
    int64_t position = 0, emitted = 0;
    int blocks = 0;
    while (current.defined()) {
        poll();
        const auto block_start = Clock::now();
        Timing timing{.benchmark = false};
        const auto context = at::cat({left, current, future.defined() ? future : blank}, 2);
        auto [codes, audio] = encode_audio(bundle, context, timing, &dac, &speech);
        const int64_t offset = head_tokens + left.size(2) / dac_stride;
        const auto infer_backbone = [&](bool first) {
            const int frames = first ? 1 : 3;
            auto input = first ? anchors.low.select(0, 0).select(1, 0).flatten(1).transpose(0, 1).contiguous()
                               : at::empty({frames * height * width, 48}, gpu());
            if (!first) checked(vidu_noise_fill(noise.get(), input.data_ptr(), input.size(0)));
            auto state = at::empty({1, 48, frames, height, width}, gpu());
            const auto condition = audio.narrow(0, first ? 0 : offset, first ? head_tokens : chunk_tokens);
            checked(vidu_backbone_infer(denoiser.get(), input.const_data_ptr(),
                    first ? caption.const_data_ptr() : nullptr, condition.const_data_ptr(), state.data_ptr(),
                    height, width, first ? caption.size(0) : 0, first, nullptr, nullptr, 0), true);
            return state.to(at::kBFloat16);
        };
        Tensor prefill;
        if (!blocks) prefill = infer_backbone(true);
        auto input = infer_backbone(false);
        if (prefill.defined()) input = at::cat({prefill, input}, 2);
        input = input.to(at::kFloat).contiguous();
        const int frames = input.size(2);
        auto sound = codes.narrow(2, offset, chunk_tokens).squeeze(0).transpose(0, 1).contiguous();
        auto latent = at::empty({1, 48, frames, 2 * height, 2 * width}, gpu());
        checked(vidu_refiner_infer(refinement.model.get(), input.const_data_ptr(), sound.const_data_ptr(),
                                  anchor.const_data_ptr(), latent.data_ptr(), frames, height, width,
                                  chunk_tokens, position, args.seed), true);
        latent = latent.to(at::kBFloat16);
        const int pixels = 4 * frames - (blocks == 0 ? 3 : 0);
        auto decoded = at::empty({pixels, 3, args.height, args.width}, gpu());
        checked(vidu_video_vae_decode(refinement.decoder.get(), latent.data_ptr(), decoded.data_ptr(),
                                     frames, 2 * height, 2 * width, true));
        auto rgb = ((decoded.clamp(-1, 1) + 1) * 127.5).round().to(at::kByte)
            .permute({0, 2, 3, 1}).contiguous().cpu();
        auto samples = !blocks ? at::cat({blank.narrow(2, 0, frame_samples), current}, 2) : current;
        auto pcm = (samples.transpose(1, 2) * 32768).floor().clamp(-32768, 32767).to(at::kShort).contiguous();
        poll();
        live_message({{"event", "frames"}, {"count", pixels}, {"block", blocks},
                      {"rgb_bytes", rgb.nbytes()}, {"pcm_bytes", pcm.nbytes()},
                      {"compute_seconds", seconds(block_start)}});
        std::cout.write(static_cast<const char*>(rgb.const_data_ptr()), rgb.nbytes());
        std::cout.write(static_cast<const char*>(pcm.const_data_ptr()), pcm.nbytes());
        std::cout.flush();
        if (!std::cout) throw std::runtime_error("Live media pipe closed");
        emitted += pixels;
        position += frames;
        ++blocks;
        if (!future.defined()) break;
        anchor = encode_image(refinement.encoder.get(), decoded.narrow(0, pixels - 1, 1).unsqueeze(2));
        left = at::cat({left, current}, 2);
        left = left.slice(2, std::max<int64_t>(0, left.size(2) - left_samples), left.size(2)).contiguous();
        current = std::move(future);
        future = read_block();
    }
    vidu_backbone_reset(denoiser.get());
    vidu_refiner_reset(refinement.model.get());
    vidu_video_vae_reset(refinement.decoder.get());
    return {{"event", "done"}, {"mode", "rolling"}, {"frames", emitted}, {"blocks", blocks},
            {"seconds", seconds(started)}};
}