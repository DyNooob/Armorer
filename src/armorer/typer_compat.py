from __future__ import annotations

import click
import typer.core


_PATCHED = False


def apply_typer_click_compatibility() -> None:
    global _PATCHED
    if _PATCHED:
        return

    original_option_init = typer.core.TyperOption.__init__

    def _patched_option_init(self, *args, **kwargs):
        flag_value = kwargs.get("flag_value", click.core.UNSET)
        option_type = kwargs.get("type")
        is_flag = kwargs.get("is_flag")

        # Typer <-> Click 8.2 compatibility:
        # Typer passes `flag_value=None` for normal options, which Click interprets
        # as "this is a flag". Convert that into the sentinel Click expects.
        if flag_value is None:
            if option_type is not None or is_flag in {None, False}:
                kwargs["flag_value"] = click.core.UNSET
            elif is_flag is True and option_type is None:
                kwargs["flag_value"] = True

        return original_option_init(self, *args, **kwargs)

    typer.core.TyperOption.__init__ = _patched_option_init

    original_argument_make_metavar = typer.core.TyperArgument.make_metavar

    def _patched_argument_make_metavar(self, ctx=None):
        return original_argument_make_metavar(self)

    typer.core.TyperArgument.make_metavar = _patched_argument_make_metavar

    _PATCHED = True


apply_typer_click_compatibility()
